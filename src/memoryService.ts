
import { cert, getApp, getApps, initializeApp } from "firebase-admin/app";
import {
  getFirestore,
  Timestamp,
  type Firestore,
} from "firebase-admin/firestore";

let dbInstance: Firestore | null = null;

const MESSAGE_COLLECTION = "processedWhatsAppMessages";
const PROCESSING_LEASE_MS = 5 * 60 * 1000;

function getFirebase(): Firestore {
  if (dbInstance) return dbInstance;

  const serviceAccountJson = process.env.FIREBASE_SERVICE_ACCOUNT_JSON;

  if (!serviceAccountJson) {
    throw new Error(
      "Missing FIREBASE_SERVICE_ACCOUNT_JSON environment variable."
    );
  }

  try {
    const serviceAccount = JSON.parse(serviceAccountJson);

    const app =
      getApps().length > 0
        ? getApp()
        : initializeApp({
            credential: cert(serviceAccount),
          });

    dbInstance = process.env.FIREBASE_DATABASE_ID
      ? getFirestore(app, process.env.FIREBASE_DATABASE_ID)
      : getFirestore(app);

    return dbInstance;
  } catch (error) {
    console.error("Firebase Admin initialization failed:", error);
    throw new Error("Firebase Admin initialization failed.");
  }
}

function handleFirestoreError(
  error: unknown,
  operation: string,
  documentPath: string
): never {
  const message =
    error instanceof Error ? error.message : String(error);

  console.error(
    `Firestore Error [${operation}] at ${documentPath}:`,
    message
  );

  throw error;
}

function getMessageDocumentId(messageId: string): string {
  if (!messageId || !messageId.trim()) {
    throw new Error("A valid WhatsApp message ID is required.");
  }

  return encodeURIComponent(messageId);
}

export async function getFarmer(farmerId: string): Promise<any> {
  const documentPath = `farmers/${farmerId}`;

  try {
    const db = getFirebase();
    const snapshot = await db.collection("farmers").doc(farmerId).get();

    return snapshot.exists ? snapshot.data() : null;
  } catch (error) {
    handleFirestoreError(error, "GET", documentPath);
  }
}

export async function saveFarmer(
  farmerId: string,
  data: any
): Promise<void> {
  const documentPath = `farmers/${farmerId}`;

  try {
    const db = getFirebase();

    await db.collection("farmers").doc(farmerId).set(data, {
      merge: true,
    });
  } catch (error) {
    handleFirestoreError(error, "WRITE", documentPath);
  }
}

/**
 * Claims an incoming WhatsApp message.
 *
 * Returns true when this process can handle the message.
 * Returns false when it has already been processed or another
 * active process currently holds the processing lease.
 */
export async function claimIncomingMessage(
  messageId: string
): Promise<boolean> {
  const documentId = getMessageDocumentId(messageId);
  const documentPath = `${MESSAGE_COLLECTION}/${documentId}`;

  try {
    const db = getFirebase();
    const messageRef = db.collection(MESSAGE_COLLECTION).doc(documentId);

    return await db.runTransaction(async (transaction) => {
      const snapshot = await transaction.get(messageRef);
      const now = Timestamp.now();
      const nowMs = now.toMillis();

      if (snapshot.exists) {
        const existing = snapshot.data();

        if (existing?.status === "processed") {
          return false;
        }

        if (existing?.status === "processing") {
          const claimedAt = existing.claimedAt as Timestamp | undefined;
          const claimedAtMs = claimedAt?.toMillis?.() ?? 0;

          if (nowMs - claimedAtMs < PROCESSING_LEASE_MS) {
            return false;
          }
        }
      }

      transaction.set(
        messageRef,
        {
          messageId,
          status: "processing",
          claimedAt: now,
          updatedAt: now,
          attempts: (snapshot.data()?.attempts ?? 0) + 1,
        },
        { merge: true }
      );

      return true;
    });
  } catch (error) {
    handleFirestoreError(error, "CLAIM MESSAGE", documentPath);
  }
}

export async function markIncomingMessageProcessed(
  messageId: string
): Promise<void> {
  const documentId = getMessageDocumentId(messageId);
  const documentPath = `${MESSAGE_COLLECTION}/${documentId}`;

  try {
    const db = getFirebase();

    await db.collection(MESSAGE_COLLECTION).doc(documentId).set(
      {
        messageId,
        status: "processed",
        processedAt: Timestamp.now(),
        updatedAt: Timestamp.now(),
      },
      { merge: true }
    );
  } catch (error) {
    handleFirestoreError(error, "MARK PROCESSED", documentPath);
  }
}

export async function markIncomingMessageFailed(
  messageId: string,
  reason?: string
): Promise<void> {
  const documentId = getMessageDocumentId(messageId);
  const documentPath = `${MESSAGE_COLLECTION}/${documentId}`;

  try {
    const db = getFirebase();

    await db.collection(MESSAGE_COLLECTION).doc(documentId).set(
      {
        messageId,
        status: "failed",
        failureReason: reason
          ? reason.slice(0, 1000)
          : "Unknown processing error",
        failedAt: Timestamp.now(),
        updatedAt: Timestamp.now(),
      },
      { merge: true }
    );
  } catch (error) {
    handleFirestoreError(error, "MARK FAILED", documentPath);
  }
}
