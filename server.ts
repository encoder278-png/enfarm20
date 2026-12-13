import express, { type Request, type Response } from "express";
import path from "path";
import dotenv from "dotenv";
import OpenAI from "openai";
import twilio from "twilio";
import rateLimit from "express-rate-limit";
import { createServer as createViteServer } from "vite";
import {
  createHmac,
  timingSafeEqual
} from "node:crypto";

import {
  getFarmer,
  saveFarmer,
  claimIncomingMessage,
  markIncomingMessageProcessed,
  markIncomingMessageFailed
} from "./src/memoryService";

dotenv.config();

// ======================================================
// 1. CONFIGURATION
// ======================================================

const PORT = Number(process.env.PORT) || 3000;

const GROQ_MODEL =
  process.env.GROQ_MODEL || "openai/gpt-oss-120b";

const GROQ_VISION_MODEL =
  process.env.GROQ_VISION_MODEL || "qwen/qwen3.8-27b";

const SUPPORTED_CROPS = [
  "mahindi",
  "maharage",
  "mpunga"
] as const;

const aiRateLimit = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    error: "Too many requests. Please try again later."
  }
});

type FarmerRecord = {
  farmerId?: string;
  name?: string | null;
  region?: string | null;
  crops?: string[];
  conversations?: Array<{
    role: string;
    text: string;
    timestamp?: string;
  }>;
  diseases?: Array<Record<string, unknown>>;
  joinedAt?: string;
  lastActive?: string;
  [key: string]: any;
};

type CropAssessment = {
  isPlant: boolean | null;
  crop: string;
  healthScore: number | null;
  riskLevel: string;
  diagnosis: string;
  severity: string;
  confidence: number;
  recommendations: string[];
  summary: string;
};

const REGION_COORDS: Record<
  string,
  { lat: number; lon: number }
> = {
  mbeya: { lat: -8.9, lon: 33.45 },
  kilimanjaro: { lat: -3.35, lon: 37.33 },
  arusha: { lat: -3.37, lon: 36.68 },
  dodoma: { lat: -6.17, lon: 35.74 },
  morogoro: { lat: -6.82, lon: 37.66 },
  mwanza: { lat: -2.52, lon: 32.9 },
  iringa: { lat: -7.77, lon: 35.69 },
  tanga: { lat: -5.07, lon: 39.1 },
  singida: { lat: -4.82, lon: 34.74 }
};

// ======================================================
// 2. GROQ CLIENT
// ======================================================

let groqClient: OpenAI | null = null;

function getGroqClient(): OpenAI {
  const apiKey = process.env.GROQ_API_KEY;

  if (!apiKey) {
    throw new Error("GROQ_API_KEY is not configured");
  }

  if (!groqClient) {
    groqClient = new OpenAI({
      apiKey,
      baseURL: "https://api.groq.com/openai/v1"
    });
  }

  return groqClient;
}

// ======================================================
// 3. GENERAL HELPERS
// ======================================================

function cleanPhoneNumber(value: string): string {
  return String(value || "")
    .replace(/^whatsapp:/i, "")
    .replace(/^wa_/i, "")
    .replace(/[^\d]/g, "");
}

function safeError(error: unknown): string {
  return error instanceof Error
    ? error.message
    : "Unknown server error";
}

function parseJsonFromAI(content: string): any {
  const cleaned = content
    .replace(/```json/gi, "")
    .replace(/```/g, "")
    .trim();

  const start = cleaned.indexOf("{");
  const end = cleaned.lastIndexOf("}");

  if (start === -1 || end === -1) {
    throw new Error("AI did not return valid JSON");
  }

  return JSON.parse(cleaned.slice(start, end + 1));
}

function normalizeCrop(value: string): string | null {
  const crop = String(value || "").toLowerCase();

  if (
    crop.includes("mahindi") ||
    crop.includes("maize") ||
    crop.includes("corn")
  ) return "mahindi";

  if (
    crop.includes("maharage") ||
    crop.includes("beans") ||
    crop.includes("bean")
  ) return "maharage";

  if (
    crop.includes("mpunga") ||
    crop.includes("rice")
  ) return "mpunga";

  return null;
}

function extractProfile(message: string) {
  const text = message.toLowerCase();

  const regions = Object.keys(REGION_COORDS);
  const region = regions.find(item => text.includes(item)) || null;

  let name: string | null = null;

  const patterns = [
    /mimi ni\s+([a-z]+)/i,
    /jina langu ni\s+([a-z]+)/i,
    /naitwa\s+([a-z]+)/i
  ];

  for (const pattern of patterns) {
    const match = message.match(pattern);
    if (match) {
      name = match[1];
      break;
    }
  }

  const crop =
    normalizeCrop(message) || null;

  return { name, region, crop };
}

// ======================================================
// 4. FARMER CONTEXT
// ======================================================

function buildFarmerContext(farmer: FarmerRecord): string {
  const recentConversations = (
    farmer.conversations || []
  )
    .slice(-8)
    .map(item => {
      const role =
        item.role === "farmer" ? "Mkulima" : "CEN";

      return `${role}: ${String(item.text || "").slice(0, 700)}`;
    })
    .join("\n");

  return `
TAARIFA ZA MKULIMA:
Jina: ${farmer.name || "Halijulikani"}
Mkoa: ${farmer.region || "Haujatajwa"}
Mazao: ${(farmer.crops || []).join(", ") || "Hayajatajwa"}

MAZUNGUMZO YA KARIBUNI:
${recentConversations || "Hakuna mazungumzo ya zamani."}
`;
}

// ======================================================
// 5. CEN SYSTEM INSTRUCTIONS
// ======================================================

function buildCenInstructions(
  farmer: FarmerRecord
): string {
  return `
${buildFarmerContext(farmer)}

Wewe ni CEN, msaidizi wa kilimo wa EnFarm nchini Tanzania.

LENGO:
Kusaidia wakulima na maafisa ugani kupata taarifa na kufanya maamuzi bora.
Wewe humsaidia mkulima lakini huchukui nafasi ya afisa ugani.

MAZAO YANAYOSAIDIWA:
1. Mahindi (maize)
2. Maharage (beans)
3. Mpunga (rice)

Usitoe utambuzi maalumu wa zao ambalo halipo kwenye orodha hii.
Eleza kwa heshima kuwa kwa sasa CEN inasaidia mahindi, maharage na mpunga.

LUGHA:
- Jibu kwa Kiswahili rahisi.
- Tumia sentensi fupi na zinazoeleweka.
- Epuka maneno magumu yasiyoelezwa.

KANUNI ZA USHAURI:
- Usibuni ugonjwa, mdudu, dalili, takwimu au matokeo.
- Tofautisha dalili zinazoonekana na sababu zinazowezekana.
- Usiseme ugonjwa umethibitishwa ikiwa ushahidi hautoshi.
- Kama taarifa haitoshi, uliza swali moja muhimu.
- Toa hatua salama na zinazotekelezeka.
- Usibuni majina ya dawa, viwango au dozi.
- Kwa viuatilifu, mkumbushe mkulima kufuata lebo iliyoidhinishwa na ushauri wa afisa ugani.
- Ikiwa tatizo ni kali, linaenea au halipungui, pendekeza kuwasiliana na afisa ugani.
- Usidai kuwa umewasiliana na afisa ikiwa mfumo haujafanya hivyo.
- Usibuni taarifa za hali ya hewa au sensa.

JIBU:
- Jibu swali moja kwa moja.
- Liwe fupi na la vitendo.
- Malizia kwa hatua moja inayofaa kuchukuliwa sasa.
- Ikiwa swali halihusu kilimo, elekeza mazungumzo kwenye kilimo.
`;
}

// ======================================================
// 6. CEN TEXT PROCESSING
// ======================================================

async function processFarmerText(
  farmerId: string,
  incomingMessage: string
): Promise<string> {
  const farmer = (
    await getFarmer(farmerId)
  ) as FarmerRecord | null;

  const currentFarmer: FarmerRecord = farmer || {
    farmerId,
    crops: [],
    conversations: [],
    diseases: []
  };

  const client = getGroqClient();

  const history = (
    currentFarmer.conversations || []
  )
    .slice(-8)
    .map(item => ({
      role: item.role === "farmer"
        ? "user" as const
        : "assistant" as const,
      content: String(item.text || "").slice(0, 1500)
    }));

  const completion = await client.chat.completions.create({
    model: GROQ_MODEL,
    messages: [
      {
        role: "system",
        content: buildCenInstructions(currentFarmer)
      },
      ...history,
      {
        role: "user",
        content: incomingMessage
      }
    ],
    temperature: 0.2,
    max_tokens: 500
  });

  const reply =
    completion.choices[0]?.message?.content?.trim() ||
    "Samahani, sijapata jibu kwa sasa. Tafadhali jaribu tena.";

  const profile = extractProfile(incomingMessage);
  const now = new Date().toISOString();

  const oldCrops = currentFarmer.crops || [];

  const updatedCrops =
    profile.crop && !oldCrops.includes(profile.crop)
      ? [...oldCrops, profile.crop]
      : oldCrops;

  await saveFarmer(farmerId, {
    ...currentFarmer,
    farmerId,
    name: profile.name || currentFarmer.name || null,
    region: profile.region || currentFarmer.region || null,
    crops: updatedCrops,
    conversations: [
      ...(currentFarmer.conversations || []).slice(-18),
      {
        role: "farmer",
        text: incomingMessage,
        timestamp: now
      },
      {
        role: "cen",
        text: reply,
        timestamp: now
      }
    ],
    lastMessage: incomingMessage,
    lastResponse: reply,
    lastActive: now
  });

  return reply;
}

// ======================================================
// 7. CROP IMAGE ANALYSIS
// ======================================================

async function analyzeCropImage(
  imageBase64: string,
  mimeType: string,
  cropHint?: string
): Promise<CropAssessment> {
  const allowedMimeTypes = [
    "image/jpeg",
    "image/png",
    "image/webp"
  ];

  if (!allowedMimeTypes.includes(mimeType)) {
    throw new Error("Unsupported image format");
  }

  const rawBase64 = imageBase64.replace(
    /^data:image\/[a-zA-Z0-9.+-]+;base64,/,
    ""
  );

  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(rawBase64)) {
    throw new Error("Invalid image encoding");
  }

  const imageBuffer = Buffer.from(rawBase64, "base64");

  if (
    imageBuffer.length === 0 ||
    imageBuffer.length > 10 * 1024 * 1024
  ) {
    throw new Error("Image must be smaller than 10 MB");
  }

  const client = getGroqClient();

  const prompt = `
Wewe ni CEN, msaidizi wa tathmini ya picha za mazao Tanzania.

MAZAO YANAYOSAIDIWA PEKEE:
- Mahindi (maize)
- Maharage (beans)
- Mpunga (rice)

Kwanza tambua kama picha ina mmea unaoonekana.

Ikiwa hakuna mmea:
isPlant=false, crop="Unknown", healthScore=null,
riskLevel="Unknown", severity="Unknown",
confidence=0, recommendations=[].

Ikiwa picha haieleweki:
isPlant=null, crop="Unknown", healthScore=null,
riskLevel="Unknown", severity="Unknown",
confidence=0, recommendations=[].

Ikiwa ni zao lisiloungwa mkono:
Usitoe utambuzi wa ugonjwa. Eleza kuwa CEN kwa sasa
inasaidia mahindi, maharage na mpunga pekee.

Kwa picha nyingine:
- Eleza dalili zinazoonekana tu.
- Usibuni ugonjwa au kisababishi.
- Usidai ugonjwa umethibitishwa kwa picha pekee.
- Tofautisha dalili na sababu zinazowezekana.
- Tumia Kiswahili rahisi.
- Usibuni dawa, dozi au asilimia za uhakika.
- Confidence iwe kati ya 0 na 1.
- Health score iwe 0 hadi 100 au null.

${cropHint ? `Mkulima anasema zao linaweza kuwa: ${cropHint}. Huu si uthibitisho.` : ""}

Rudisha JSON pekee yenye fields:
isPlant, crop, healthScore, riskLevel, diagnosis,
severity, confidence, recommendations, summary.
`;

  const completion = await client.chat.completions.create({
    model: GROQ_VISION_MODEL,
    messages: [
      {
        role: "user",
        content: [
          { type: "text", text: prompt },
          {
            type: "image_url",
            image_url: {
              url: `data:${mimeType};base64,${rawBase64}`
            }
          }
        ]
      }
    ],
    temperature: 0.1,
    max_tokens: 700
  });

  const content =
    completion.choices[0]?.message?.content || "";

  const parsed = parseJsonFromAI(content);

  return {
    isPlant:
      typeof parsed.isPlant === "boolean"
        ? parsed.isPlant
        : null,
    crop: String(parsed.crop || "Unknown"),
    healthScore:
      typeof parsed.healthScore === "number"
        ? Math.max(0, Math.min(100, parsed.healthScore))
        : null,
    riskLevel: String(parsed.riskLevel || "Unknown"),
    diagnosis: String(parsed.diagnosis || "Tathmini haijakamilika."),
    severity: String(parsed.severity || "Unknown"),
    confidence:
      typeof parsed.confidence === "number"
        ? Math.max(0, Math.min(1, parsed.confidence))
        : 0,
    recommendations: Array.isArray(parsed.recommendations)
      ? parsed.recommendations.map(String).slice(0, 6)
      : [],
    summary: String(parsed.summary || "Tathmini imekamilika.")
  };
}

// ======================================================
// 8. META WHATSAPP HELPERS
// ======================================================

async function sendMetaWhatsAppText(
  to: string,
  message: string
): Promise<any> {
  const accessToken = process.env.WHATSAPP_ACCESS_TOKEN;
  const phoneNumberId = process.env.WHATSAPP_PHONE_NUMBER_ID;
  const apiVersion = process.env.WHATSAPP_GRAPH_API_VERSION;

  if (!accessToken || !phoneNumberId || !apiVersion) {
    throw new Error("Meta WhatsApp environment variables are missing");
  }

  const recipient = cleanPhoneNumber(to);

  if (!recipient || !message.trim()) {
    throw new Error("Invalid WhatsApp recipient or message");
  }

  const response = await fetch(
    `https://graph.facebook.com/${apiVersion}/${phoneNumberId}/messages`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        messaging_product: "whatsapp",
        recipient_type: "individual",
        to: recipient,
        type: "text",
        text: {
          preview_url: false,
          body: message.slice(0, 4096)
        }
      })
    }
  );

  const result = await response.json().catch(() => ({}));

  if (!response.ok) {
    throw new Error(
      `Meta send failed (${response.status}): ${JSON.stringify(result)}`
    );
  }

  return result;
}

async function markMetaMessageRead(
  messageId: string
): Promise<void> {
  const accessToken = process.env.WHATSAPP_ACCESS_TOKEN;
  const phoneNumberId = process.env.WHATSAPP_PHONE_NUMBER_ID;
  const apiVersion = process.env.WHATSAPP_GRAPH_API_VERSION;

  if (!accessToken || !phoneNumberId || !apiVersion) {
    return;
  }

  try {
    await fetch(
      `https://graph.facebook.com/${apiVersion}/${phoneNumberId}/messages`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${accessToken}`,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          messaging_product: "whatsapp",
          status: "read",
          message_id: messageId
        })
      }
    );
  } catch (error) {
    console.error("Could not mark Meta message as read:", error);
  }
}

// ======================================================
// 9. META IMAGE DOWNLOAD
// ======================================================

async function downloadMetaImage(
  mediaId: string
): Promise<{ base64: string; mimeType: string }> {
  const accessToken = process.env.WHATSAPP_ACCESS_TOKEN;
  const apiVersion = process.env.WHATSAPP_GRAPH_API_VERSION;

  if (!accessToken || !apiVersion) {
    throw new Error("Meta image credentials are missing");
  }

  const metadataResponse = await fetch(
    `https://graph.facebook.com/${apiVersion}/${mediaId}`,
    {
      headers: {
        Authorization: `Bearer ${accessToken}`
      }
    }
  );

  const metadata = await metadataResponse.json() as any;

  if (!metadataResponse.ok || !metadata.url) {
    throw new Error("Could not retrieve WhatsApp image URL");
  }

  const imageResponse = await fetch(metadata.url, {
    headers: {
      Authorization: `Bearer ${accessToken}`
    }
  });

  if (!imageResponse.ok) {
    throw new Error("Could not download WhatsApp image");
  }

  const mimeType =
    imageResponse.headers.get("content-type")?.split(";")[0] ||
    metadata.mime_type ||
    "image/jpeg";

  const buffer = Buffer.from(
    await imageResponse.arrayBuffer()
  );

  if (
    buffer.length === 0 ||
    buffer.length > 10 * 1024 * 1024
  ) {
    throw new Error("WhatsApp image exceeds the 10 MB limit");
  }

  return {
    base64: buffer.toString("base64"),
    mimeType
  };
}
// ======================================================
// 10. REGIONAL WEATHER
// ======================================================

async function getWeatherForRegion(
  regionName: string
): Promise<string | null> {
  const key = String(regionName || "")
    .toLowerCase()
    .trim();

  const coords = REGION_COORDS[key];

  if (!coords) return null;

  try {
    const url =
      `https://api.open-meteo.com/v1/forecast` +
      `?latitude=${coords.lat}` +
      `&longitude=${coords.lon}` +
      `&current=temperature_2m,precipitation,relative_humidity_2m` +
      `&daily=precipitation_sum,temperature_2m_max,temperature_2m_min` +
      `&timezone=Africa%2FNairobi&forecast_days=3`;

    const response = await fetch(url);

    if (!response.ok) return null;

    const data = await response.json();

    return JSON.stringify({
      region: regionName,
      source: "Open-Meteo",
      note: "Huu ni utabiri wa eneo la mkoa, si kipimo cha moja kwa moja shambani.",
      forecast: data
    });
  } catch (error) {
    console.error("Weather request failed:", error);
    return null;
  }
}

// ======================================================
// 11. FARMER REPORT
// ======================================================

function buildFarmerReport(
  farmer: FarmerRecord
): string {
  const conversations = farmer.conversations || [];
  const assessments = farmer.diseases || [];

  const recentMessages = conversations
    .slice(-10)
    .map(item => {
      const role =
        item.role === "farmer" ? "Mkulima" : "CEN";

      return `${role}: ${item.text || ""}`;
    })
    .join("\n");

  const recentAssessments = assessments
    .slice(-5)
    .map((item: any, index: number) => {
      return `${index + 1}. ${item.cropType || "Zao halijatajwa"}: ${item.diagnosis || "Hakuna utambuzi"} (${item.timestamp || ""})`;
    })
    .join("\n");

  return `
RIPOTI YA MKULIMA - ENFARM

Jina: ${farmer.name || "Halijulikani"}
Namba ya mkulima: ${farmer.farmerId || "Haipo"}
Mkoa: ${farmer.region || "Haujatajwa"}
Mazao: ${(farmer.crops || []).join(", ") || "Hayajatajwa"}

Tarehe ya kujiunga: ${farmer.joinedAt || "Haijulikani"}
Mara ya mwisho kutumia mfumo: ${farmer.lastActive || "Haijulikani"}

MAZUNGUMZO YA HIVI KARIBUNI:
${recentMessages || "Hakuna mazungumzo."}

TATHMINI ZA MAZAO:
${recentAssessments || "Hakuna tathmini zilizohifadhiwa."}

Taarifa hii imetokana na rekodi zilizohifadhiwa kwenye EnFarm.
`;
}

// ======================================================
// 12. SAVE IMAGE ASSESSMENT
// ======================================================

async function processFarmerImage(
  farmerId: string,
  base64: string,
  mimeType: string,
  cropHint?: string
): Promise<string> {
  const assessment = await analyzeCropImage(
    base64,
    mimeType,
    cropHint
  );

  let reply: string;

  if (assessment.isPlant === false) {
    reply =
      "Picha hii haionyeshi mmea unaoweza kuchunguzwa. " +
      "Tafadhali tuma picha ya mahindi, maharage au mpunga.";
  } else if (assessment.isPlant === null) {
    reply =
      "Picha haieleweki vizuri. Tafadhali tuma picha nyingine " +
      "iliyo wazi ya jani au mmea mzima.";
  } else if (!normalizeCrop(assessment.crop)) {
    reply =
      "Nimeona mmea kwenye picha, lakini CEN kwa sasa " +
      "inasaidia mahindi, maharage na mpunga pekee.";
  } else {
    reply =
      `TATHMINI YA CEN\n\n` +
      `Zao: ${assessment.crop}\n` +
      `Dalili: ${assessment.diagnosis}\n` +
      `Kiwango cha hatari: ${assessment.riskLevel}\n` +
      `Ukali: ${assessment.severity}\n\n` +
      `USHAURI:\n${assessment.recommendations
        .map((item, index) => `${index + 1}. ${item}`)
        .join("\n")}\n\n` +
      `MUHTASARI:\n${assessment.summary}\n\n` +
      `Kumbuka: Hii ni tathmini ya awali ya picha, si uthibitisho wa mwisho wa ugonjwa.`;
  }

  const farmer = (
    await getFarmer(farmerId)
  ) as FarmerRecord | null;

  const currentFarmer: FarmerRecord = farmer || {
    farmerId,
    crops: [],
    diseases: [],
    conversations: []
  };

  const now = new Date().toISOString();

  const updatedDiseases = [
    ...(currentFarmer.diseases || [])
  ];

  if (
    assessment.isPlant === true &&
    normalizeCrop(assessment.crop)
  ) {
    updatedDiseases.push({
      source: "whatsapp_image",
      cropType: assessment.crop,
      diagnosis: assessment.diagnosis,
      severity: assessment.severity,
      riskLevel: assessment.riskLevel,
      confidence: assessment.confidence,
      recommendations: assessment.recommendations,
      timestamp: now
    });
  }

  await saveFarmer(farmerId, {
    ...currentFarmer,
    farmerId,
    diseases: updatedDiseases,
    conversations: [
      ...(currentFarmer.conversations || []).slice(-18),
      {
        role: "farmer",
        text: "[Alituma picha ya zao]",
        timestamp: now
      },
      {
        role: "cen",
        text: reply,
        timestamp: now
      }
    ],
    lastResponse: reply,
    lastActive: now
  });

  return reply;
}

// ======================================================
// 13. META WEBHOOK SIGNATURE VERIFICATION
// ======================================================

function verifyMetaWebhookSignature(
  req: Request
): boolean {
  const appSecret = process.env.META_APP_SECRET;
  const signature = req.headers["x-hub-signature-256"];
  const rawBody = (req as any).rawBody;

  if (
    !appSecret ||
    typeof signature !== "string" ||
    !Buffer.isBuffer(rawBody)
  ) {
    return false;
  }

  const expected =
    "sha256=" +
    createHmac("sha256", appSecret)
      .update(rawBody)
      .digest("hex");

  const receivedBuffer = Buffer.from(signature);
  const expectedBuffer = Buffer.from(expected);

  if (receivedBuffer.length !== expectedBuffer.length) {
    return false;
  }

  return timingSafeEqual(
    receivedBuffer,
    expectedBuffer
  );
}

// ======================================================
// 14. PROCESS ONE META MESSAGE
// ======================================================

async function processMetaMessage(
  message: any,
  phoneNumberId: string
): Promise<void> {
  const messageId = String(message.id || "");
  const sender = cleanPhoneNumber(String(message.from || ""));

  if (!messageId || !sender) {
    console.warn("Meta message missing ID or sender");
    return;
  }

  const configuredPhoneId =
    process.env.WHATSAPP_PHONE_NUMBER_ID;

  if (
    configuredPhoneId &&
    phoneNumberId !== configuredPhoneId
  ) {
    console.warn("Ignored message for an unexpected WhatsApp number");
    return;
  }

  const claimed = await claimIncomingMessage(
    messageId,
    {
      provider: "meta",
      sender,
      messageType: message.type || "unknown",
      receivedAt: new Date().toISOString()
    }
  );

  if (!claimed) {
    console.log("Duplicate or currently processing message:", messageId);
    return;
  }

  try {
    await markMetaMessageRead(messageId);

    let reply: string;

    if (message.type === "text") {
      const incomingText = String(
        message.text?.body || ""
      ).trim();

      if (!incomingText) {
        throw new Error("Incoming text message is empty");
      }

      reply = await processFarmerText(
        sender,
        incomingText
      );
    } else if (message.type === "image") {
      const mediaId = String(
        message.image?.id || ""
      );

      if (!mediaId) {
        throw new Error("Incoming image has no media ID");
      }

      const image = await downloadMetaImage(mediaId);

      reply = await processFarmerImage(
        sender,
        image.base64,
        image.mimeType
      );
    } else {
      reply =
        "Kwa sasa CEN inapokea ujumbe wa maandishi na picha za mazao. " +
        "Tafadhali tuma swali la kilimo au picha ya mahindi, maharage au mpunga.";
    }

    const sendResult = await sendMetaWhatsAppText(
      sender,
      reply
    );

    await markIncomingMessageProcessed(
      messageId,
      {
        replySentAt: new Date().toISOString(),
        providerMessageId:
          sendResult?.messages?.[0]?.id || null
      }
    );

  } catch (error) {
    console.error(
      "Meta message processing failed:",
      safeError(error)
    );

    await markIncomingMessageFailed(
      messageId,
      safeError(error)
    ).catch(err => {
      console.error("Could not mark message failed:", err);
    });

    // Avoid sending internal errors or credentials to the farmer.
    await sendMetaWhatsAppText(
      sender,
      "Samahani, tumepata hitilafu ya muda. Tafadhali jaribu tena baadaye."
    ).catch(err => {
      console.error("Could not send error reply:", safeError(err));
    });
  }
}

// ======================================================
// 15. PROCESS META WEBHOOK PAYLOAD
// ======================================================

async function processMetaWebhookPayload(
  payload: any
): Promise<void> {
  if (payload.object !== "whatsapp_business_account") {
    return;
  }

  for (const entry of payload.entry || []) {
    for (const change of entry.changes || []) {
      if (change.field !== "messages") continue;

      const value = change.value || {};
      const phoneNumberId = String(
        value.metadata?.phone_number_id || ""
      );

      for (const message of value.messages || []) {
        await processMetaMessage(
          message,
          phoneNumberId
        );
      }
    }
  }
}
// ======================================================
// 16. SERVER STARTUP
// ======================================================

async function startServer(): Promise<void> {
  const app = express();

  app.set("trust proxy", 1);

  // Preserve raw request body for Meta signature verification.
  app.use(
    express.json({
      limit: "20mb",
      verify: (req, _res, buffer) => {
        (req as any).rawBody = Buffer.from(buffer);
      }
    })
  );

  app.use(
    express.urlencoded({
      limit: "20mb",
      extended: true
    })
  );

  // ====================================================
  // 17. HEALTH CHECK
  // ====================================================

  app.get("/api/health", (_req, res) => {
    res.json({
      status: "ok",
      service: "EnFarm",
      timestamp: new Date().toISOString(),
      groqConfigured: Boolean(process.env.GROQ_API_KEY),
      firebaseConfigured: Boolean(
        process.env.FIREBASE_SERVICE_ACCOUNT_JSON
      ),
      metaWhatsAppConfigured: Boolean(
        process.env.WHATSAPP_ACCESS_TOKEN &&
        process.env.WHATSAPP_PHONE_NUMBER_ID &&
        process.env.WHATSAPP_GRAPH_API_VERSION
      ),
      supportedCrops: [
        "maize",
        "beans",
        "rice"
      ]
    });
  });

  // ====================================================
  // 18. META WEBHOOK VERIFICATION
  // ====================================================

  app.get("/api/whatsapp/meta", (req, res) => {
    const mode = req.query["hub.mode"];
    const token = req.query["hub.verify_token"];
    const challenge = req.query["hub.challenge"];

    const verifyToken =
      process.env.WHATSAPP_VERIFY_TOKEN;

    if (
      mode === "subscribe" &&
      Boolean(verifyToken) &&
      token === verifyToken &&
      typeof challenge === "string"
    ) {
      console.log("Meta WhatsApp webhook verified");

      return res
        .status(200)
        .type("text/plain")
        .send(challenge);
    }

    console.warn("Meta webhook verification failed");

    return res.sendStatus(403);
  });

  // ====================================================
  // 19. META INCOMING WEBHOOK
  // ====================================================

  app.post(
    "/api/whatsapp/meta",
    async (req, res) => {
      if (!verifyMetaWebhookSignature(req)) {
        console.warn("Rejected Meta webhook signature");
        return res.sendStatus(401);
      }

      const payload = req.body;

      if (
        !payload ||
        payload.object !== "whatsapp_business_account"
      ) {
        return res.sendStatus(404);
      }

      // Acknowledge Meta quickly. Processing happens in the
      // background; durable queueing is a future improvement.
      res.sendStatus(200);

      void processMetaWebhookPayload(payload).catch(error => {
        console.error(
          "Meta webhook processing error:",
          safeError(error)
        );
      });
    }
  );

  // ====================================================
  // 20. WEB CHAT
  // ====================================================

  app.post(
    "/api/chat",
    aiRateLimit,
    async (req, res) => {
      try {
        const message = String(
          req.body?.message || ""
        ).trim();

        const farmerId = String(
          req.body?.farmerId || ""
        ).trim();

        if (!message) {
          return res.status(400).json({
            error: "Message is required"
          });
        }

        if (!farmerId) {
          return res.status(400).json({
            error: "farmerId is required"
          });
        }

        if (message.length > 5000) {
          return res.status(400).json({
            error: "Message is too long"
          });
        }

        const reply = await processFarmerText(
          farmerId,
          message
        );

        return res.json({
          success: true,
          response: reply,
          reply,
          farmerId
        });

      } catch (error) {
        console.error("Web chat error:", safeError(error));

        return res.status(500).json({
          error: "CEN is temporarily unavailable. Please try again."
        });
      }
    }
  );

  // ====================================================
  // 21. IMAGE ANALYSIS API
  // ====================================================

  app.post(
    "/api/analyze-image",
    aiRateLimit,
    async (req, res) => {
      try {
        const imageBase64 = String(
          req.body?.imageBase64 ||
          req.body?.image ||
          ""
        );

        const mimeType = String(
          req.body?.mimeType ||
          "image/jpeg"
        );

        const cropHint = String(
          req.body?.cropType || ""
        );

        if (!imageBase64) {
          return res.status(400).json({
            error: "Image is required"
          });
        }

        const assessment = await analyzeCropImage(
          imageBase64,
          mimeType,
          cropHint
        );

        return res.json({
          success: true,
          assessment
        });

      } catch (error) {
        console.error(
          "Image analysis error:",
          safeError(error)
        );

        return res.status(500).json({
          error: "Image analysis failed. Please try again."
        });
      }
    }
  );

  // ====================================================
  // 22. FARMER REPORT API
  // ====================================================

  app.get(
    "/api/farmers/:farmerId/report",
    async (req, res) => {
      try {
        const farmerId = String(
          req.params.farmerId || ""
        );

        const farmer = (
          await getFarmer(farmerId)
        ) as FarmerRecord | null;

        if (!farmer) {
          return res.status(404).json({
            error: "Farmer not found"
          });
        }

        return res.json({
          success: true,
          report: buildFarmerReport(farmer),
          farmer
        });

      } catch (error) {
        console.error(
          "Farmer report error:",
          safeError(error)
        );

        return res.status(500).json({
          error: "Could not generate farmer report"
        });
      }
    }
  );

  // ====================================================
  // 23. MANUAL WHATSAPP MESSAGE
  // ====================================================

  app.post(
    "/api/whatsapp-send",
    async (req, res) => {
      try {
        const adminKey = process.env.ADMIN_API_KEY;

        if (
          !adminKey ||
          req.headers["x-admin-key"] !== adminKey
        ) {
          return res.status(401).json({
            error: "Unauthorized"
          });
        }

        const to = String(req.body?.to || "");
        const message = String(
          req.body?.message || ""
        ).trim();

        if (!to || !message) {
          return res.status(400).json({
            error: "Recipient and message are required"
          });
        }

        const result = await sendMetaWhatsAppText(
          to,
          message
        );

        return res.json({
          success: true,
          provider: "meta",
          messageId:
            result?.messages?.[0]?.id || null
        });

      } catch (error) {
        console.error(
          "Manual WhatsApp send failed:",
          safeError(error)
        );

        return res.status(500).json({
          error: "WhatsApp message could not be sent"
        });
      }
    }
  );

  // ====================================================
  // 24. TWILIO COMPATIBILITY WEBHOOK
  // ====================================================

  app.post(
    "/api/whatsapp",
    async (req, res) => {
      const from = String(req.body?.From || "");
      const body = String(req.body?.Body || "").trim();

      const accountSid = process.env.TWILIO_ACCOUNT_SID;
      const authToken = process.env.TWILIO_AUTH_TOKEN;
      const twilioFrom = process.env.TWILIO_WHATSAPP_NUMBER;

      if (!accountSid || !authToken || !twilioFrom) {
        return res.status(503).send(
          "Twilio is not configured."
        );
      }

      if (!from || !body) {
        return res.status(400).send(
          "Missing sender or message."
        );
      }

      const twiml = new twilio.twiml.MessagingResponse();

      twiml.message(
        "Ninachunguza swali lako. Utapokea majibu ya CEN hivi karibuni."
      );

      res.type("text/xml").send(twiml.toString());

      // Process after returning the immediate TwiML response.
      void (async () => {
        try {
          const farmerId = cleanPhoneNumber(from);

          const reply = await processFarmerText(
            farmerId,
            body
          );

          const client = twilio(
            accountSid,
            authToken
          );

          await client.messages.create({
            from: twilioFrom,
            to: from,
            body: reply
          });

        } catch (error) {
          console.error(
            "Twilio processing error:",
            safeError(error)
          );
        }
      })();
    }
  );

  // ====================================================
  // 25. RECOMMENDATIONS API
  // ====================================================

  app.get(
    "/api/recommendations",
    aiRateLimit,
    async (_req, res) => {
      const fallback = {
        pestControl:
          "Chunguza mimea mara kwa mara na tafuta ushauri wa afisa ugani kabla ya kutumia kiuatilifu.",
        irrigation:
          "Kagua unyevunyevu wa udongo kabla ya kumwagilia.",
        fertilization:
          "Tumia mbolea kulingana na mahitaji ya udongo na ushauri wa kitaalamu.",
        harvesting:
          "Vuna zao linapofikia ukomavu unaofaa na hifadhi kwenye sehemu kavu."
      };

      try {
        const client = getGroqClient();

        const completion =
          await client.chat.completions.create({
            model: GROQ_MODEL,
            messages: [
              {
                role: "system",
                content:
                  "Wewe ni mshauri wa kilimo Tanzania. " +
                  "Toa ushauri wa jumla ulio salama kwa mahindi, " +
                  "maharage na mpunga pekee. Usibuni takwimu, " +
                  "hali ya hewa, majina ya dawa au dozi. " +
                  "Rudisha JSON pekee."
              },
              {
                role: "user",
                content: `
Toa ushauri mfupi wa Kiswahili kwa maeneo haya:
pestControl, irrigation, fertilization, harvesting.

Rudisha JSON yenye fields hizi pekee:
{
  "pestControl": "...",
  "irrigation": "...",
  "fertilization": "...",
  "harvesting": "..."
}
`
              }
            ],
            temperature: 0.2,
            max_tokens: 350
          });

        const content =
          completion.choices[0]?.message?.content || "";

        const parsed = parseJsonFromAI(content);

        return res.json({
          pestControl: String(
            parsed.pestControl || fallback.pestControl
          ),
          irrigation: String(
            parsed.irrigation || fallback.irrigation
          ),
          fertilization: String(
            parsed.fertilization || fallback.fertilization
          ),
          harvesting: String(
            parsed.harvesting || fallback.harvesting
          )
        });

      } catch (error) {
        console.error(
          "Recommendations error:",
          safeError(error)
        );

        return res.json(fallback);
      }
    }
  );

  // ====================================================
  // 26. WEATHER API
  // ====================================================

  app.get(
    "/api/weather/:region",
    async (req, res) => {
      const region = String(
        req.params.region || ""
      ).toLowerCase();

      const weather = await getWeatherForRegion(region);

      if (!weather) {
        return res.status(404).json({
          error: "Weather information is unavailable for this region"
        });
      }

      return res.json({
        success: true,
        data: JSON.parse(weather)
      });
    }
  );

  // ====================================================
  // 27. VITE AND PRODUCTION FRONTEND
  // ====================================================

  if (process.env.NODE_ENV !== "production") {
    const vite = await createViteServer({
      server: {
        middlewareMode: true
      },
      appType: "spa"
    });

    app.use(vite.middlewares);

  } else {
    const distPath = path.join(
      process.cwd(),
      "dist"
    );

    app.use(express.static(distPath));

    app.get("*", (_req, res) => {
      res.sendFile(
        path.join(distPath, "index.html")
      );
    });
  }

  // ====================================================
  // 28. START LISTENING
  // ====================================================

  app.listen(PORT, "0.0.0.0", () => {
    console.log(
      `EnFarm server running on port ${PORT}`
    );
  });
}

// ======================================================
// 29. START APPLICATION
// ======================================================

startServer().catch(error => {
  console.error(
    "Failed to start EnFarm:",
    safeError(error)
  );

  process.exit(1);
});
