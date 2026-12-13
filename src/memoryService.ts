
import {
  cert,
  getApps,
  initializeApp,
  type App
} from "firebase-admin/app";

import {
  FieldValue,
  getFirestore,
  type Firestore
} from "firebase-admin/firestore";

// ======================================================
// 1. TYPES
// ======================================================

type FirestoreRecord = Record<string, any>;

type IncomingMessageMetadata = {
  provider?: string;
  sender?: string;
  messageType?: string;
  receivedAt?: string;
  [key: string]: any;
};

// ======================================================
// 2. FIREBASE ADMIN INITIALIZATION
// ======================================================

let firebaseApp: App | null = null;
let database: Firestore | null = null;

function getDatabase(): Firestore {
  if (database) {
    return database;
  }

  const serviceAccountJSON =
    process.env.FIREBASE_SERVICE_ACCOUNT_JSON;

  if (!serviceAccountJSON) {
    throw new Error(
      "FIREBASE_SERVICE_ACCOUNT_JSON is not configured"
    );
  }

  let serviceAccount: FirestoreRecord;

  try {
    serviceAccount = JSON.parse(serviceAccountJSON);
  } catch {
    throw new Error(
      "FIREBASE_SERVICE_ACCOUNT_JSON contains invalid JSON"
    );
  }

  if (
    !serviceAccount.project_id ||
    !serviceAccount.client_email ||
    !serviceAccount.private_key
  ) {
    throw new Error(
      "Firebase service account is missing required credentials"
    );
  }

  // Environment variables sometimes store newlines as \n.
  serviceAccount.private_key =
    String(serviceAccount.private_key).replace(/\\n/g, "\n");

  // Reuse an existing Firebase Admin app if available.
  const existingApps = getApps();

  if (existingApps.length > 0) {
    firebaseApp = existingApps[0];
  } else {
    firebaseApp = initializeApp({
      credential: cert(serviceAccount),
      projectId: serviceAccount.project_id
    });
  }

  // Use the configured database ID when supplied.
  const databaseId =
    process.env.FIREBASE_DATABASE_ID?.trim();

  database = databaseId
    ? getFirestore(firebaseApp, databaseId)
    : getFirestore(firebaseApp);

  console.log(
    "EnFarm Firebase Admin connected successfully"
  );

  return database;
}

// ======================================================
// 3. DOCUMENT ID VALIDATION
// ======================================================

function validateDocumentId(value: string): string {
  const id = String(value || "").trim();

  if (!id) {
    throw new Error("Firestore document ID is required");
  }

  if (id.length > 512 || id.includes("/")) {
    throw new Error("Invalid Firestore document ID");
  }

  return id;
}

// ======================================================
// 4. GET FARMER
// ======================================================

export async function getFarmer(
  farmerId: string
): Promise<FirestoreRecord | null> {
  const id = validateDocumentId(farmerId);

  const db = getDatabase();

  const farmerRef = db
    .collection("farmers")
    .doc(id);

  const snapshot = await farmerRef.get();

  if (!snapshot.exists) {
    return null;
  }

  return {
    ...snapshot.data(),
    farmerId: id
  } as FirestoreRecord;
}

// ======================================================
// 5. SAVE FARMER
// ======================================================

export async function saveFarmer(
  farmerId: string,
  data: FirestoreRecord
): Promise<void> {
  const id = validateDocumentId(farmerId);

  if (
    !data ||
    typeof data !== "object" ||
    Array.isArray(data)
  ) {
    throw new Error("Invalid farmer data");
  }

  const db = getDatabase();

  const farmerRef = db
    .collection("farmers")
    .doc(id);

  await farmerRef.set(
    {
      ...data,
      farmerId: id,
      updatedAt: new Date().toISOString()
    },
    {
      merge: true
    }
  );
}

// ======================================================
// 6. CLAIM INCOMING WHATSAPP MESSAGE
// ======================================================

/**
 * Prevents the same incoming WhatsApp message from
 * being processed multiple times.
 *
 * Returns:
 * true  = this server claimed the message.
 * false = message was already processed or is being processed.
 *
 * Failed messages can be retried.
 * Stale processing messages can be reclaimed after the lease.
 */

export async function claimIncomingMessage(
  messageId: string,
  metadata: IncomingMessageMetadata = {}
): Promise<boolean> {
  const id = validateDocumentId(messageId);

  const db = getDatabase();

  const messageRef = db
    .collection("whatsappIncomingMessages")
    .doc(id);

  const now = Date.now();
  const leaseDuration = 5 * 60 * 1000;

  return db.runTransaction(async transaction => {
    const snapshot = await transaction.get(messageRef);

    const current = snapshot.exists
      ? snapshot.data()
      : undefined;

    // Never process a successfully completed message again.
    if (current?.status === "processed") {
      return false;
    }

    // Do not allow two active workers to process the same message.
    if (current?.status === "processing") {
      const existingLease = Number(
        current.leaseUntilMs || 0
      );

      if (existingLease > now) {
        return false;
      }
    }

    const attemptNumber =
      Number(current?.attempts || 0) + 1;

    transaction.set(
      messageRef,
      {
        ...metadata,

        messageId: id,

        status: "processing",

        attempts: attemptNumber,

        createdAt:
          current?.createdAt ||
          new Date(now).toISOString(),

        claimedAt:
          new Date(now).toISOString(),

        updatedAt:
          new Date(now).toISOString(),

        leaseUntilMs:
          now + leaseDuration,

        lastError: FieldValue.delete()
      },
      {
        merge: true
      }
    );

    return true;
  });
}

// ======================================================
// 7. MARK MESSAGE AS PROCESSED
// ======================================================

/**
 * Call after CEN has processed the incoming message
 * and the WhatsApp reply has been accepted by the provider.
 */

export async function markIncomingMessageProcessed(
  messageId: string,
  details: FirestoreRecord = {}
): Promise<void> {
  const id = validateDocumentId(messageId);

  const db = getDatabase();

  const messageRef = db
    .collection("whatsappIncomingMessages")
    .doc(id);

  await messageRef.set(
    {
      ...details,

      messageId: id,

      status: "processed",

      processedAt:
        new Date().toISOString(),

      updatedAt:
        new Date().toISOString(),

      leaseUntilMs: 0,

      lastError: FieldValue.delete()
    },
    {
      merge: true
    }
  );
}

// ======================================================
// 8. MARK MESSAGE AS FAILED
// ======================================================

/**
 * Failed messages remain eligible for retry.
 * Never store API tokens, credentials or private keys
 * in the error field.
 */

export async function markIncomingMessageFailed(
  messageId: string,
  errorMessage: string
): Promise<void> {
  const id = validateDocumentId(messageId);

  const db = getDatabase();

  const messageRef = db
    .collection("whatsappIncomingMessages")
    .doc(id);

  await messageRef.set(
    {
      messageId: id,

      status: "failed",

      failedAt:
        new Date().toISOString(),

      updatedAt:
        new Date().toISOString(),

      leaseUntilMs: 0,

      lastError: String(errorMessage || "Unknown error")
        .slice(0, 500)
    },
    {
      merge: true
    }
  );
}

// ======================================================
// 9. EXPORT STATUS
// ======================================================

export function isFirebaseConfigured(): boolean {
  return Boolean(
    process.env.FIREBASE_SERVICE_ACCOUNT_JSON
  );
}
