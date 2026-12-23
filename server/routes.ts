import type { Express } from "express";
import { createServer, type Server } from "http";
import { storage } from "./storage";
import { 
  insertBookSchema, 
  insertUserSchema, 
  insertCirculationSchema,
  insertInventorySchema,
  insertSystemConfigSchema,
  insertResourceTypeSchema,
  insertCategorySchema,
  insertErpIntegrationSchema,
  insertErpWhitelistSchema,
  insertOrgUnitSchema,
  insertLibrarySchema,
  insertBookCopySchema,
  insertBookTransferSchema,
  insertLibraryMembershipSchema,
  insertLibraryAccessRequestSchema,
  insertAuditSessionSchema,
  insertInventoryItemSchema,
  insertSearchAttributeTypeSchema,
  insertSearchAttributeValueSchema,
  insertPaymentMethodSchema,
  type User,
  users,
} from "@shared/schema";
import { calculateAccruedFine, computeAccruedFine, getCirculationFineSummary, loadGlobalCirculationDefaults, loadFineCalculationMode, invalidateCirculationPolicyCache, CIRCULATION_POLICY_KEY, FINE_CALCULATION_MODE_KEY, type FineCalculationMode } from "./fines";
import { z } from "zod";
import { fromZodError } from "zod-validation-error";
import crypto from "crypto";
import nodemailer from "nodemailer";
import * as XLSX from "xlsx";
import { passwordResetOtps, passwordSetupTokens } from "@shared/schema";
import { db } from "./db";
import { eq, and, gt, desc, isNull, or } from "drizzle-orm";
import multer from "multer";
import { setupSwagger } from "./swagger";
import { logAudit, invalidateAuditConfigCache } from "./audit";
import { STAFF_MODULES, moduleForApiPath } from "@shared/staff-modules";
import { registerReservationRoutes, resolveLibraryReservationDays } from "./reservations";
import { registerErpExtraRoutes } from "./erp-extra";
import { registerDigitalResourceRoutes } from "./digital-resources";
import { registerLostDamagedRoutes } from "./lost-damaged";
import { registerTransferRoutes } from "./transfer-routes";
import { loadNotificationSetup, saveNotificationSetup, toPublicNotificationSetup, type NotificationSetup } from "./notification-setup";
import { emitNotification, retryNotificationAttempt, sendProviderTest, verifyNotificationProvider, type NotificationAttempt } from "./notification-service";
import { normalizeIsbn } from "@shared/isbn";
import {
  completeNotificationOAuth,
  configureMetaWaba,
  createNotificationOAuthState,
  getNotificationOAuthUrl,
  loadMetaWabaPhones,
  refreshMetaCatalog,
  verifyNotificationOAuthState,
  type NotificationOAuthProvider,
} from "./notification-oauth";

const MAX_WHITELIST_ENTRIES = 5;
const Z3950_RATE_LIMIT_WINDOW_MS = 60_000;
const Z3950_RATE_LIMIT_MAX_REQUESTS = 30;
const z3950RateLimits = new Map<number, { count: number; resetAt: number }>();

const bookCopyIdentifierRemediationSchema = z.object({
  copyId: z.number().int().positive(),
  field: z.enum(["barcode", "internalSSN", "userDefinedSSN"]),
  expectedValue: z.string().nullable(),
  replacement: z.string().nullable(),
}).superRefine((value, context) => {
  if (value.field === "barcode" && value.replacement === null) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["replacement"],
      message: "Barcode cannot be cleared",
    });
  }
  if (value.replacement !== null && value.replacement.trim().length === 0) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["replacement"],
      message: "Replacement must not be blank",
    });
  }
});

const copyAllocationSchema = z.object({
  copyIds: z.array(z.number().int().positive()).min(1).max(5000),
  libraryId: z.number().int().positive(),
  ssnMode: z.enum(["GENERATE", "SUPPLIED"]),
  ssnPrefix: z.string().trim().min(1).max(50).optional(),
  ssnAssignments: z.array(z.object({
    copyId: z.number().int().positive(),
    ssn: z.string().trim().min(1).max(200),
  })).max(5000).optional(),
}).superRefine((value, context) => {
  if (new Set(value.copyIds).size !== value.copyIds.length) {
    context.addIssue({ code: z.ZodIssueCode.custom, message: "copyIds must not contain duplicates", path: ["copyIds"] });
  }
  if (value.ssnMode === "GENERATE" && !value.ssnPrefix) {
    context.addIssue({ code: z.ZodIssueCode.custom, message: "SSN prefix is required", path: ["ssnPrefix"] });
  }
  if (value.ssnMode === "SUPPLIED" && (!value.ssnAssignments || value.ssnAssignments.length === 0)) {
    context.addIssue({ code: z.ZodIssueCode.custom, message: "Supplied SSN assignments are required", path: ["ssnAssignments"] });
  }
});

type InventoryImportMode = "EXISTING_SSN" | "GENERATE_SSN";

interface InventoryImportBook {
  bookRef: string;
  isbn: string;
  title: string;
  author: string;
  publisher: string | null;
  publishedYear: number | null;
  category: string;
  format: "PHYSICAL" | "EBOOK" | "AUDIOBOOK";
  shelfLocation: string | null;
  existingBookId: number | null;
}

interface InventoryImportCopy {
  rowNumber: number;
  bookRef: string;
  libraryCode: string;
  existingSSN: string | null;
  existingBarcode: string | null;
  shelfLocation: string | null;
  status: "AVAILABLE" | "CHECKED_OUT" | "LOST" | "DAMAGED" | "IN_TRANSIT" | "RESERVED";
  acquisitionDate: Date | null;
  acquisitionSource: string | null;
  price: number | null;
}

interface InventoryImportAllocation {
  rowNumber: number;
  bookRef: string;
  libraryCode: string;
  copyCount: number;
  ssnPrefix: string;
  shelfLocation: string | null;
  acquisitionDate: Date | null;
  acquisitionSource: string | null;
  price: number | null;
}

interface InventoryImportPreview {
  mode: InventoryImportMode;
  books: InventoryImportBook[];
  copies: InventoryImportCopy[];
  allocations: InventoryImportAllocation[];
  stats: {
    books: number;
    existingBooks: number;
    newBooks: number;
    copies: number;
    libraries: number;
    errors: number;
    warnings: number;
  };
  errors: Array<{ sheet: string; row: number; message: string; severity: "error" | "warning" }>;
  createdAt: number;
  status: "READY" | "COMPLETED";
  result?: Record<string, unknown>;
}

const inventoryImportPreviews = new Map<string, InventoryImportPreview>();
const INVENTORY_IMPORT_MAX_ROWS = 50_000;
const INVENTORY_IMPORT_MAX_COPIES = 100_000;
const INVENTORY_IMPORT_PREVIEW_TTL_MS = 30 * 60 * 1000;

function pruneInventoryImportPreviews() {
  const cutoff = Date.now() - INVENTORY_IMPORT_PREVIEW_TTL_MS;
  inventoryImportPreviews.forEach((preview, token) => {
    if (preview.createdAt < cutoff) inventoryImportPreviews.delete(token);
  });
}

function trimImportValue(value: unknown): string {
  return String(value ?? "").trim();
}

function normalizeImportHeader(value: unknown): string {
  return trimImportValue(value).toLocaleLowerCase().replace(/[^a-z0-9]+/g, "");
}

function parseImportInteger(value: string): number | null {
  if (!value) return null;
  const parsed = Number.parseInt(value.replace(/,/g, ""), 10);
  return Number.isFinite(parsed) ? parsed : null;
}

function parseImportPrice(value: string): number | null {
  if (!value) return null;
  const parsed = Number.parseFloat(value.replace(/,/g, ""));
  return Number.isFinite(parsed) ? Math.round(parsed) : null;
}

function parseImportDate(value: string): Date | null {
  if (!value) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

function sanitizeImportToken(value: string): string {
  return value.replace(/[^A-Z0-9-]/gi, "-").replace(/-+/g, "-").replace(/^-|-$/g, "").slice(0, 30) || "IMPORT";
}

function readInventoryImportSheet(
  workbook: XLSX.WorkBook,
  sheetName: string,
  requiredHeaders: string[],
): { rows: Array<{ rowNumber: number; values: Record<string, string> }>; errors: Array<{ sheet: string; row: number; message: string; severity: "error" | "warning" }> } {
  const errors: Array<{ sheet: string; row: number; message: string; severity: "error" | "warning" }> = [];
  const worksheet = workbook.Sheets[sheetName];
  if (!worksheet) {
    errors.push({ sheet: sheetName, row: 1, message: `Missing required "${sheetName}" worksheet`, severity: "error" });
    return { rows: [], errors };
  }

  const matrix = XLSX.utils.sheet_to_json(worksheet, { header: 1, defval: "", raw: false }) as unknown[][];
  if (matrix.length === 0) {
    errors.push({ sheet: sheetName, row: 1, message: "Worksheet must contain a header row", severity: "error" });
    return { rows: [], errors };
  }

  const headers = (matrix[0] || []).map((header) => trimImportValue(header));
  const indexes = new Map(headers.map((header, index) => [normalizeImportHeader(header), index]));
  for (const requiredHeader of requiredHeaders) {
    if (!indexes.has(normalizeImportHeader(requiredHeader))) {
      errors.push({ sheet: sheetName, row: 1, message: `Missing required column "${requiredHeader}"`, severity: "error" });
    }
  }
  if (errors.length > 0) return { rows: [], errors };

  const rows = matrix.slice(1).map((rawRow, index) => {
    const values: Record<string, string> = {};
    for (const header of headers) {
      const columnIndex = indexes.get(normalizeImportHeader(header));
      values[header] = columnIndex === undefined ? "" : trimImportValue(rawRow[columnIndex]);
    }
    return { rowNumber: index + 2, values };
  }).filter(({ values }) => Object.values(values).some(Boolean));

  return { rows, errors };
}

function importValue(values: Record<string, string>, header: string): string {
  const wanted = normalizeImportHeader(header);
  const key = Object.keys(values).find((candidate) => normalizeImportHeader(candidate) === wanted);
  return key ? values[key] : "";
}

function createInventoryTemplate(mode: InventoryImportMode): Buffer {
  const workbook = XLSX.utils.book_new();
  const books = [
    ["Book Ref", "ISBN", "Title", "Author", "Publisher", "Published Year", "Category", "Format", "Shelf Location"],
    ["BK-001", "978-0132350884", "Clean Code", "Robert C. Martin", "Prentice Hall", "2008", "Computer Science", "PHYSICAL", "CS-001"],
  ];
  const secondSheet = mode === "EXISTING_SSN"
    ? [
        ["Book Ref", "Library Code", "Existing SSN", "Existing Barcode", "Shelf Location", "Status", "Acquisition Date", "Acquisition Source", "Price"],
        ["BK-001", "MAIN", "LIB-000001", "", "CS-001", "AVAILABLE", "2026-01-15", "Migration", "4500"],
      ]
    : [
        ["Book Ref", "Library Code", "Copy Count", "SSN Prefix", "Shelf Location", "Acquisition Date", "Acquisition Source", "Price"],
        ["BK-001", "MAIN", "25", "MAIN", "CS-001", "2026-01-15", "Purchase", "4500"],
      ];
  const secondSheetName = mode === "EXISTING_SSN" ? "Copies" : "Allocations";
  const booksSheet = XLSX.utils.aoa_to_sheet(books);
  const secondWorksheet = XLSX.utils.aoa_to_sheet(secondSheet);
  for (const worksheet of [booksSheet, secondWorksheet]) {
    worksheet["!cols"] = Array.from({ length: 12 }, () => ({ wch: 20 }));
  }
  XLSX.utils.book_append_sheet(workbook, booksSheet, "Books");
  XLSX.utils.book_append_sheet(workbook, secondWorksheet, secondSheetName);
  return XLSX.write(workbook, { type: "buffer", bookType: "xlsx" });
}

const z3950SearchSchema = z.object({
  query: z.string().trim().min(1).max(200).optional(),
  isbn: z.string().trim().min(1).max(200).optional(),
  server: z.enum([
    "auto",
    "open-library",
    "google-books",
    "abebooks",
    "loc",
    "ox",
    "bl",
    "worldcat",
  ]).optional(),
}).refine((value) => value.query || value.isbn, {
  message: "A search query is required",
});

function checkZ3950RateLimit(userId: number): { allowed: boolean; retryAfterSeconds?: number } {
  const now = Date.now();
  const current = z3950RateLimits.get(userId);
  if (!current || current.resetAt <= now) {
    z3950RateLimits.set(userId, { count: 1, resetAt: now + Z3950_RATE_LIMIT_WINDOW_MS });
    return { allowed: true };
  }
  if (current.count >= Z3950_RATE_LIMIT_MAX_REQUESTS) {
    return {
      allowed: false,
      retryAfterSeconds: Math.max(1, Math.ceil((current.resetAt - now) / 1000)),
    };
  }
  current.count += 1;
  return { allowed: true };
}

function decodeHtmlEntities(value: string): string {
  return value
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&quot;/gi, '"')
    .replace(/&apos;/gi, "'")
    .replace(/&#39;/gi, "'")
    .replace(/&#(\d+);/g, (_, code) => String.fromCodePoint(Number(code)))
    .replace(/&#x([0-9a-f]+);/gi, (_, code) => String.fromCodePoint(parseInt(code, 16)));
}

export function extractGoogleBooksWebRecord(html: string, isbn: string): any | null {
  const stripMarkup = (value: string) =>
    decodeHtmlEntities(value.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim());
  const metadata = new Map<string, string>();

  for (const rowMatch of Array.from(html.matchAll(/<tr[^>]*class=["']metadata_row["'][^>]*>([\s\S]*?)<\/tr>/gi))) {
    const cells = Array.from(rowMatch[1].matchAll(/<td[^>]*>([\s\S]*?)<\/td>/gi)).map((match) => stripMarkup(match[1]));
    if (cells.length >= 2 && cells[0]) {
      metadata.set(cells[0], cells[1]);
    }
  }

  const title =
    metadata.get("Title") ||
    html.match(/<meta\s+name=["']title["']\s+content=["']([^"']+)["']/i)?.[1] ||
    "";
  const author = metadata.get("Authors") || "";
  const publisher = metadata.get("Publisher") || "";
  const subjects = metadata.get("Subjects") || "";
  const matchedIsbn =
    metadata.get("ISBN")?.match(/\b97[89]\d{10}\b/)?.[0] ||
    metadata.get("ISBN")?.match(/\b\d{9}[\dX]\b/i)?.[0] ||
    isbn;

  if (!title.trim()) return null;

  const volumeId = html.match(/https:\/\/books\.google\.com\/books\?id=([a-zA-Z0-9_-]+)/i)?.[1];
  return {
    id: `gb-web-${matchedIsbn}`,
    title: stripMarkup(title),
    author: author || "Unknown Author",
    isbn: matchedIsbn,
    publisher: publisher || "Unknown Publisher",
    year: publisher.match(/\b(?:19|20)\d{2}\b/)?.[0] || "",
    source: "Google Books",
    category: subjects
      .split(/\s*[›>]\s*/)
      .map((subject) => subject.trim())
      .filter(Boolean)
      .slice(0, 3)
      .join(", ") || "General",
    cover: volumeId
      ? `https://books.google.com/books/content?id=${volumeId}&printsec=frontcover&img=1&zoom=1&source=gbs_api`
      : null,
  };
}

async function searchGoogleBooksWeb(isbn: string): Promise<any | null> {
  const response = await fetch(
    `https://books.google.com/books?vid=ISBN${encodeURIComponent(isbn)}&hl=en`,
    { signal: AbortSignal.timeout(8_000) },
  );
  if (!response.ok) return null;
  return extractGoogleBooksWebRecord(await response.text(), isbn);
}

export function extractAbeBooksWebRecord(html: string, isbn: string): any | null {
  const escapedMarker = `\\"isbn13\\":\\"${isbn}\\"`;
  const plainMarker = `"isbn13":"${isbn}"`;
  const markerIndex = Math.max(html.indexOf(escapedMarker), html.indexOf(plainMarker));
  if (markerIndex < 0) return null;

  const listing = html.slice(markerIndex, markerIndex + 5_000).replace(/\\"/g, '"');
  const readField = (field: string): string => {
    const match = listing.match(new RegExp(`"${field}"\\s*:\\s*"((?:\\\\.|[^"\\\\])*)"`));
    if (!match) return "";
    try {
      return JSON.parse(`"${match[1]}"`);
    } catch {
      return decodeHtmlEntities(match[1]);
    }
  };

  const title = readField("title");
  if (!title) return null;

  return {
    id: `abebooks-${isbn}`,
    title,
    author: readField("author") || "Unknown Author",
    isbn,
    publisher: readField("publisher") || "Unknown Publisher",
    year: "",
    source: "AbeBooks",
    category: "General",
    cover: readField("fullSizePictureUrl") || `https://pictures.abebooks.com/isbn/${isbn}-us.jpg`,
  };
}

async function searchAbeBooksWeb(isbn: string): Promise<any | null> {
  const response = await fetch(
    `https://www.abebooks.com/servlet/SearchResults?isbn=${encodeURIComponent(isbn)}`,
    {
      headers: { "User-Agent": "LibraryCatalogMetadataSearch/1.0" },
      signal: AbortSignal.timeout(8_000),
    },
  );
  if (!response.ok) return null;
  return extractAbeBooksWebRecord(await response.text(), isbn);
}

function getSessionId(req: any): string | undefined {
  const cookieId = req.cookies && req.cookies.session_id;
  if (cookieId) return cookieId;
  const auth = req.headers?.authorization || req.headers?.Authorization;
  if (typeof auth === 'string' && auth.toLowerCase().startsWith('bearer ')) {
    return auth.slice(7).trim();
  }
  const x = req.headers?.['x-session-id'];
  if (typeof x === 'string' && x.trim()) return x.trim();
  return undefined;
}

function getPublicOrigin(req: any): string {
  const forwardedHost = req.headers?.["x-forwarded-host"];
  const host = (typeof forwardedHost === "string" ? forwardedHost.split(",")[0].trim() : req.get("host")) || "localhost:5000";
  const forwardedProto = req.headers?.["x-forwarded-proto"];
  const protocol = (typeof forwardedProto === "string" ? forwardedProto.split(",")[0].trim() : req.protocol) || "http";
  return `${protocol}://${host}`;
}

async function sendPasswordSetupInvitation(req: any, user: User): Promise<{
  sent: boolean;
  attempts: NotificationAttempt[];
  expiresAt: Date;
  error?: string;
}> {
  const setupToken = crypto.randomBytes(32).toString("base64url");
  const tokenHash = crypto.createHash("sha256").update(setupToken).digest("hex");
  const expiresAt = new Date(Date.now() + 48 * 60 * 60 * 1000);

  await db.update(passwordSetupTokens)
    .set({ used: true })
    .where(and(eq(passwordSetupTokens.userId, user.id), eq(passwordSetupTokens.used, false)));
  await db.insert(passwordSetupTokens).values({
    userId: user.id,
    tokenHash,
    expiresAt,
  });

  const setupLink = `${getPublicOrigin(req)}/setup-password?token=${encodeURIComponent(setupToken)}`;
  let attempts: NotificationAttempt[] = [];
  let error: string | undefined;
  try {
    attempts = await emitNotification(storage, {
      eventId: "USER_PASSWORD_SETUP",
      recipient: user.email,
      recipientsByChannel: {
        EMAIL: user.email,
        SMS: user.phone || "",
        WHATSAPP: user.phone || "",
      },
      values: {
        name: user.name,
        firstName: user.name.trim().split(/\s+/)[0] || user.name,
        username: user.username,
        setupLink,
        setupUrl: setupLink,
        expiresAt: expiresAt.toISOString(),
        message: `Welcome ${user.name}. Set your password using this link: ${setupLink}`,
      },
    });
  } catch (notificationError) {
    error = notificationError instanceof Error ? notificationError.message : "Notification delivery failed";
  }

  const sent = attempts.some((attempt) => attempt.status === "SENT");
  const deliveryError = attempts
    .filter((attempt) => attempt.status === "FAILED")
    .map((attempt) => `${attempt.channel}: ${attempt.error || "delivery failed"}`)
    .join("; ");
  if (sent) {
    await db.update(passwordSetupTokens)
      .set({ sentAt: new Date(), deliveryError: deliveryError || null })
      .where(eq(passwordSetupTokens.tokenHash, tokenHash));
  } else {
    error = error || attempts.map((attempt) => attempt.error).filter(Boolean).join("; ") || "No active notification route is configured";
    await db.update(passwordSetupTokens)
      .set({ deliveryError: error })
      .where(eq(passwordSetupTokens.tokenHash, tokenHash));
  }

  return { sent, attempts, expiresAt, error };
}

async function toAdminUserView(user: User) {
  const [latestToken] = await db.select().from(passwordSetupTokens)
    .where(eq(passwordSetupTokens.userId, user.id))
    .orderBy(desc(passwordSetupTokens.createdAt))
    .limit(1);
  const passwordSet = Boolean(user.password && user.password.trim());
  let passwordSetupStatus: "SET" | "ERP_MANAGED" | "INVITATION_SENT" | "INVITATION_PARTIAL" | "INVITATION_EXPIRED" | "DELIVERY_FAILED" | "NOT_SENT" | "LINK_USED" = "NOT_SENT";
  if (user.erpIntegrationId) passwordSetupStatus = "ERP_MANAGED";
  else if (passwordSet) passwordSetupStatus = "SET";
  else if (latestToken?.used) passwordSetupStatus = "LINK_USED";
  else if (latestToken?.sentAt && latestToken.expiresAt <= new Date()) passwordSetupStatus = "INVITATION_EXPIRED";
  else if (latestToken?.sentAt && latestToken.deliveryError) passwordSetupStatus = "INVITATION_PARTIAL";
  else if (latestToken?.sentAt) passwordSetupStatus = "INVITATION_SENT";
  else if (latestToken) passwordSetupStatus = "DELIVERY_FAILED";

  const { password, ...safeUser } = user;
  return {
    ...safeUser,
    passwordSetupStatus,
    passwordSetupSentAt: latestToken?.sentAt || null,
    passwordSetupExpiresAt: latestToken?.expiresAt || null,
    passwordSetupDeliveryError: latestToken?.deliveryError || null,
  };
}

async function requireStaff(req: any, res: any): Promise<any | null> {
  const sessionId = getSessionId(req);
  if (!sessionId) { res.status(401).json({ error: "Authentication required" }); return null; }
  const session = await storage.getSession(sessionId);
  if (!session) { res.status(401).json({ error: "Invalid session" }); return null; }
  const user = await storage.getUser(session.userId);
  if (!user) { res.status(401).json({ error: "User not found" }); return null; }
  if (user.role !== 'ADMIN' && user.role !== 'LIBRARIAN') {
    res.status(403).json({ error: "Staff access required" });
    return null;
  }
  const restricted = Array.isArray(user.moduleRestrictions) ? user.moduleRestrictions : [];
  const moduleId = moduleForApiPath(req.path);
  if (moduleId && restricted.includes(moduleId) && !(user.role === "ADMIN" && !user.erpIntegrationId)) {
    res.status(403).json({ error: "Your account does not have access to this module" });
    return null;
  }
  return user;
}

async function requireAuthenticatedUser(req: any, res: any): Promise<any | null> {
  const sessionId = getSessionId(req);
  if (!sessionId) { res.status(401).json({ error: "Authentication required" }); return null; }
  const session = await storage.getSession(sessionId);
  if (!session) { res.status(401).json({ error: "Invalid session" }); return null; }
  const user = await storage.getUser(session.userId);
  if (!user) { res.status(401).json({ error: "User not found" }); return null; }
  const moduleId = user.category === "STAFF" ? moduleForApiPath(req.path) : null;
  if (
    moduleId
    && user.moduleRestrictions?.includes(moduleId)
    && !(user.role === "ADMIN" && !user.erpIntegrationId)
  ) {
    res.status(403).json({ error: "Your account does not have access to this module" });
    return null;
  }
  return user;
}

async function requireLocalAdmin(req: any, res: any): Promise<any | null> {
  const sessionId = getSessionId(req);
  if (!sessionId) {
    res.status(401).json({ error: "Authentication required" });
    return null;
  }
  const session = await storage.getSession(sessionId);
  if (!session) {
    res.status(401).json({ error: "Invalid session" });
    return null;
  }
  const user = await storage.getUser(session.userId);
  if (!user || user.role !== 'ADMIN') {
    res.status(403).json({ error: "Only administrators can access this resource" });
    return null;
  }
  if (user.erpIntegrationId) {
    res.status(403).json({ error: "Only local administrators can access this resource" });
    return null;
  }
  return user;
}

async function requireBookAllocationAdmin(req: any, res: any): Promise<any | null> {
  const user = await requireAuthenticatedUser(req, res);
  if (!user) return null;
  if (user.role !== "ADMIN" || (user.erpIntegrationId && user.category !== "STAFF")) {
    res.status(403).json({ error: "Only library administrators can allocate book copies" });
    return null;
  }
  return user;
}

async function getBookAllocationLibraryScope(user: User): Promise<Set<number> | null> {
  if (!user.erpIntegrationId) return null;
  const now = new Date();
  const memberships = await storage.getMembershipsByUser(user.id);
  return new Set(
    memberships
      .filter((membership) => membership.isActive && (!membership.expiresAt || membership.expiresAt > now))
      .map((membership) => membership.libraryId),
  );
}

async function getAccessibleLibrariesForUser(user: User) {
  const allLibraries = await storage.getAllLibraries();
  if (user.role !== "LIBRARIAN") {
    return allLibraries;
  }
  const memberships = await storage.getMembershipsByUser(user.id);
  const now = new Date();
  const accessibleIds = new Set(
    memberships
      .filter((membership) => membership.isActive && (!membership.expiresAt || membership.expiresAt > now))
      .map((membership) => membership.libraryId),
  );
  return allLibraries.filter((library) => accessibleIds.has(library.id));
}

async function getLibraryScopeForStaff(user: User): Promise<Set<number> | null> {
  if (user.role !== "LIBRARIAN") return null;
  return new Set((await getAccessibleLibrariesForUser(user)).map((library) => library.id));
}

async function getUsersVisibleToStaff(user: User, category?: "STAFF" | "PATRON") {
  if (user.role === "ADMIN") {
    return category ? storage.getUsersByCategory(category) : storage.getAllUsers();
  }

  if (category === "PATRON") {
    return storage.getUsersByCategory("PATRON");
  }

  const [staffUsers, patronUsers, libraries] = await Promise.all([
    storage.getUsersByCategory("STAFF"),
    category ? Promise.resolve([]) : storage.getUsersByCategory("PATRON"),
    getAccessibleLibrariesForUser(user),
  ]);
  const memberships = (
    await Promise.all(libraries.map((library) => storage.getMembershipsByLibrary(library.id)))
  ).flat();
  const now = new Date();
  const visibleStaffIds = new Set(
    memberships
      .filter((membership) => membership.isActive && (!membership.expiresAt || membership.expiresAt > now))
      .map((membership) => membership.userId),
  );
  const visibleStaff = staffUsers.filter((staffUser) => visibleStaffIds.has(staffUser.id));
  return category === "STAFF" ? visibleStaff : [...visibleStaff, ...patronUsers];
}

async function presentUsersToStaff(currentUser: User, users: User[]) {
  if (currentUser.role === "ADMIN") {
    return Promise.all(users.map(toAdminUserView));
  }
  return users.map(({ password, ...safeUser }) => safeUser);
}

async function requireLibraryAccess(req: any, res: any, libraryId: number): Promise<User | null> {
  const currentUser = await requireStaff(req, res);
  if (!currentUser) return null;
  if (currentUser.role !== "LIBRARIAN") return currentUser;
  const memberships = await storage.getMembershipsByUser(currentUser.id);
  const now = new Date();
  const hasAccess = memberships.some(
    (membership) =>
      membership.libraryId === libraryId
      && membership.isActive
      && (!membership.expiresAt || membership.expiresAt > now),
  );
  if (!hasAccess) {
    res.status(403).json({ error: "You are not assigned to this library" });
    return null;
  }
  return currentUser;
}

function isBookCopyIdentifierConflict(error: unknown): error is { conflictingCopyIds: number[] } {
  return error instanceof Error
    && error.name === "BookCopyIdentifierConflictError"
    && Array.isArray((error as any).conflictingCopyIds);
}

function generateAppId(): string {
  return `LIB-${crypto.randomBytes(16).toString('hex').toUpperCase()}`;
}

function generateSecretKey(): string {
  return crypto.randomBytes(32).toString('base64url');
}

function generateSalt(): string {
  return crypto.randomBytes(16).toString('hex');
}

function hashSecret(secret: string, salt: string): string {
  return crypto.pbkdf2Sync(secret, salt, 100000, 64, 'sha512').toString('hex');
}

function verifySecret(secret: string, hash: string, salt: string): boolean {
  const testHash = hashSecret(secret, salt);
  return crypto.timingSafeEqual(Buffer.from(hash), Buffer.from(testHash));
}

export async function registerRoutes(
  httpServer: Server,
  app: Express
): Promise<Server> {
  
  // Setup Swagger API documentation
  setupSwagger(app);
  
  // ===== Books API =====
  app.get("/api/books", async (req, res) => {
    try {
      const { search, attributeValueIds, status } = req.query;

      const attrIds = attributeValueIds
        ? String(attributeValueIds).split(',').map(Number).filter(n => !isNaN(n))
        : [];

      let books;
      if (search && typeof search === 'string') {
        books = await storage.searchBooks(search);
      } else {
        books = await storage.getAllBooks();
      }

      if (attrIds.length > 0) {
        const allowedBookIds = new Set(
          (await storage.getBookIdsByAttributeValueIds(attrIds))
        );
        books = books.filter(b => allowedBookIds.has(b.id));
      }
      if (status && typeof status === "string") {
        books = books.filter(b => b.status === status);
      }

      const attributesByBook = await storage.getResourceSearchAttributesForBooks(books.map(b => b.id));
      const booksWithAttributes = books.map(b => ({
        ...b,
        searchAttributes: attributesByBook.get(b.id) || [],
      }));

      const hasPagination = req.query.limit !== undefined || req.query.offset !== undefined;
      if (!hasPagination) {
        return res.json(booksWithAttributes);
      }
      const requestedLimit = Number.parseInt(String(req.query.limit ?? "24"), 10);
      const limit = Number.isFinite(requestedLimit) ? Math.min(Math.max(requestedLimit, 1), 100) : 24;
      const requestedOffset = Number.parseInt(String(req.query.offset ?? "0"), 10);
      const offset = Number.isFinite(requestedOffset) ? Math.max(requestedOffset, 0) : 0;
      const pageBooks = booksWithAttributes.slice(offset, offset + limit);
      res.json({
        books: pageBooks,
        total: booksWithAttributes.length,
        limit,
        offset,
        hasMore: offset + pageBooks.length < booksWithAttributes.length,
      });
    } catch (error) {
      console.error("Error fetching books:", error);
      res.status(500).json({ error: "Failed to fetch books" });
    }
  });

  app.get("/api/books/:id", async (req, res) => {
    try {
      const id = parseInt(req.params.id);
      const book = await storage.getBook(id);
      
      if (!book) {
        return res.status(404).json({ error: "Book not found" });
      }
      
      res.json(book);
    } catch (error) {
      console.error("Error fetching book:", error);
      res.status(500).json({ error: "Failed to fetch book" });
    }
  });

  // Book Dashboard - Get book details with library allocations and recent circulation
  app.get("/api/books/:id/dashboard", async (req, res) => {
    try {
      const currentUser = await requireStaff(req, res);
      if (!currentUser) return;
      const bookId = parseInt(req.params.id);
      const book = await storage.getBook(bookId);
      
      if (!book) {
        return res.status(404).json({ error: "Book not found" });
      }
      
      // Get all copies for this book
      const copies = await storage.getBookCopiesByBook(bookId);
      
      // Get all libraries to map names
      const libraries = await storage.getAllLibraries();
      const libraryMap = new Map(libraries.map(lib => [lib.id, lib]));
      
      // Group copies by library with stats
      const libraryAllocations: Record<number, {
        libraryId: number;
        libraryName: string;
        libraryCode: string;
        total: number;
        available: number;
        checkedOut: number;
        reserved: number;
        damaged: number;
        lost: number;
        inTransit: number;
      }> = {};
      
      // Get active circulations for this book to cross-reference copy statuses
      const activeCirculations = await storage.getActiveCirculationByBookAll(bookId);
      // Build a set of copy IDs that are actively checked out via circulation records
      const activeCopyIds = new Set(activeCirculations.filter(c => c.bookCopyId).map(c => c.bookCopyId!));
      // Count circulations without a specific copy (legacy records)
      const circulationsWithoutCopy = activeCirculations.filter(c => !c.bookCopyId).length;

      for (const copy of copies) {
        const libId = copy.libraryId || 0;
        if (!libraryAllocations[libId]) {
          const lib = libId ? libraryMap.get(libId) : null;
          libraryAllocations[libId] = {
            libraryId: libId,
            libraryName: lib?.name || (libId === 0 ? "Unallocated" : "Unknown"),
            libraryCode: lib?.code || (libId === 0 ? "N/A" : "???"),
            total: 0,
            available: 0,
            checkedOut: 0,
            reserved: 0,
            damaged: 0,
            lost: 0,
            inTransit: 0,
          };
        }
        
        libraryAllocations[libId].total++;

        // If copy is marked AVAILABLE but has an active circulation, count as checked out
        const effectiveStatus = (copy.status === "AVAILABLE" && activeCopyIds.has(copy.id))
          ? "CHECKED_OUT"
          : copy.status;

        switch (effectiveStatus) {
          case "AVAILABLE": libraryAllocations[libId].available++; break;
          case "CHECKED_OUT": libraryAllocations[libId].checkedOut++; break;
          case "RESERVED": libraryAllocations[libId].reserved++; break;
          case "DAMAGED": libraryAllocations[libId].damaged++; break;
          case "LOST": libraryAllocations[libId].lost++; break;
          case "IN_TRANSIT": libraryAllocations[libId].inTransit++; break;
        }
      }

      // For circulations without a specific copy, adjust the unallocated bucket
      // These are legacy records where no copy was selected — reduce available, increase checkedOut
      if (circulationsWithoutCopy > 0) {
        const unallocId = 0;
        if (!libraryAllocations[unallocId]) {
          libraryAllocations[unallocId] = {
            libraryId: 0,
            libraryName: "Unallocated",
            libraryCode: "N/A",
            total: 0,
            available: 0,
            checkedOut: 0,
            reserved: 0,
            damaged: 0,
            lost: 0,
            inTransit: 0,
          };
        }
        // Move copies from available to checkedOut for legacy circulations
        const adjust = Math.min(circulationsWithoutCopy, libraryAllocations[unallocId].available);
        libraryAllocations[unallocId].available -= adjust;
        libraryAllocations[unallocId].checkedOut += adjust;
        // If not enough unallocated copies, check the circulation's library
        const remaining = circulationsWithoutCopy - adjust;
        if (remaining > 0) {
          for (const circ of activeCirculations.filter(c => !c.bookCopyId)) {
            const circLibId = circ.libraryId || 0;
            if (libraryAllocations[circLibId] && libraryAllocations[circLibId].available > 0) {
              libraryAllocations[circLibId].available--;
              libraryAllocations[circLibId].checkedOut++;
            }
          }
        }
      }
      
      // Get recent circulation records for this book
      const recentCirculationRaw = await storage.getRecentCirculationByBook(bookId, 10);
      
      // Enrich with user info
      const recentCirculation = await Promise.all(recentCirculationRaw.map(async (record) => {
        const user = await storage.getUser(record.userId);
        const library = record.libraryId ? libraryMap.get(record.libraryId) : null;
        return {
          ...record,
          userName: user?.name || 'Unknown',
          userEmail: user?.email || '',
          libraryName: library?.name || null,
        };
      }));
      
      // Calculate financial information
      const finesData = await storage.getBookFinesSummary(bookId);
      
      // Calculate acquisition data from copies
      let totalAcquisitionCost = 0;
      const acquisitionHistory: {
        date: Date | null;
        source: string | null;
        cost: number;
        quantity: number;
      }[] = [];
      
      // Group copies by acquisition date and source
      const acquisitionGroups = new Map<string, { date: Date | null; source: string | null; cost: number; quantity: number }>();
      
      for (const copy of copies) {
        const price = copy.price ?? book.unitPrice ?? 0;
        totalAcquisitionCost += price;
        
        const acqDate = copy.acquisitionDate ? new Date(copy.acquisitionDate) : null;
        const acqDateKey = acqDate && !isNaN(acqDate.getTime()) ? acqDate.toISOString() : 'unknown';
        const key = `${acqDateKey}_${copy.acquisitionSource || 'unknown'}_${price}`;
        const existing = acquisitionGroups.get(key);
        if (existing) {
          existing.cost += price;
          existing.quantity += 1;
        } else {
          acquisitionGroups.set(key, {
            date: acqDate && !isNaN(acqDate.getTime()) ? acqDate : null,
            source: copy.acquisitionSource,
            cost: price,
            quantity: 1,
          });
        }
      }
      
      // Sort acquisition history by date (newest first)
      const sortedAcquisitions = Array.from(acquisitionGroups.values())
        .sort((a, b) => {
          if (!a.date) return 1;
          if (!b.date) return -1;
          return b.date.getTime() - a.date.getTime();
        });
      
      res.json({
        book,
        totalCopies: copies.length,
        libraryAllocations: Object.values(libraryAllocations),
        recentCirculation,
        financials: {
          totalFinesCollected: finesData.paidFines,
          totalFinesOutstanding: finesData.outstandingFines,
          totalFinesWaived: finesData.waivedFines,
          totalAcquisitionCost,
        },
        acquisitionHistory: sortedAcquisitions,
      });
    } catch (error) {
      console.error("Error fetching book dashboard:", error);
      res.status(500).json({ error: "Failed to fetch book dashboard" });
    }
  });

  // Focused resource history: acquisition batches, condition reports, and
  // the current physical count across every library and unallocated stock.
  app.get("/api/books/:id/history", async (req, res) => {
    try {
      const currentUser = await requireStaff(req, res);
      if (!currentUser) return;
      const bookId = parseInt(req.params.id);
      if (isNaN(bookId)) {
        return res.status(400).json({ error: "Invalid book ID" });
      }

      const book = await storage.getBook(bookId);
      if (!book) {
        return res.status(404).json({ error: "Book not found" });
      }

      const [copies, libraries, conditionResult] = await Promise.all([
        storage.getBookCopiesByBook(bookId),
        storage.getAllLibraries(),
        storage.getLostDamagedReports({ bookId, limit: 1000 }),
      ]);
      const libraryMap = new Map(libraries.map((library) => [library.id, library]));
      const counts = new Map<number, {
        libraryId: number;
        libraryName: string;
        accessionNumbers: string[];
        totalCopies: number;
        presentCopies: number;
        availableCopies: number;
        checkedOutCopies: number;
        damagedCopies: number;
        lostCopies: number;
      }>();
      const purchases = new Map<string, {
        date: Date | null;
        source: string | null;
        quantity: number;
        cost: number;
        unitPrice: number;
      }>();

      for (const copy of copies) {
        const libraryId = copy.libraryId ?? 0;
        const library = libraryId ? libraryMap.get(libraryId) : undefined;
        const count = counts.get(libraryId) ?? {
          libraryId,
          libraryName: library?.name ?? "Unallocated",
          accessionNumbers: [],
          totalCopies: 0,
          presentCopies: 0,
          availableCopies: 0,
          checkedOutCopies: 0,
          damagedCopies: 0,
          lostCopies: 0,
        };
        if (copy.accessionNumber) count.accessionNumbers.push(copy.accessionNumber);
        count.totalCopies += 1;
        if (copy.status !== "LOST") count.presentCopies += 1;
        if (copy.status === "AVAILABLE") count.availableCopies += 1;
        if (copy.status === "CHECKED_OUT") count.checkedOutCopies += 1;
        if (copy.status === "DAMAGED") count.damagedCopies += 1;
        if (copy.status === "LOST") count.lostCopies += 1;
        counts.set(libraryId, count);

        const unitPrice = copy.price ?? book.unitPrice ?? 0;
        const date = copy.acquisitionDate ? new Date(copy.acquisitionDate) : null;
        const validDate = date && !isNaN(date.getTime()) ? date : null;
        const dateKey = validDate ? validDate.toISOString() : "unknown";
        const source = copy.acquisitionSource || null;
        const key = `${dateKey}|${source || "unknown"}|${unitPrice}`;
        const purchase = purchases.get(key);
        if (purchase) {
          purchase.quantity += 1;
          purchase.cost += unitPrice;
        } else {
          purchases.set(key, {
            date: validDate,
            source,
            quantity: 1,
            cost: unitPrice,
            unitPrice,
          });
        }
      }

      const byLibrary = Array.from(counts.values()).sort((a, b) => {
        if (a.libraryId === 0) return 1;
        if (b.libraryId === 0) return -1;
        return a.libraryName.localeCompare(b.libraryName);
      });

      res.json({
        book,
        purchases: Array.from(purchases.values()).sort((a, b) => {
          if (!a.date) return 1;
          if (!b.date) return -1;
          return b.date.getTime() - a.date.getTime();
        }),
        conditionRecords: conditionResult.reports.map((report) => ({
          id: report.id,
          type: report.type,
          date: report.reportDate,
          status: report.status,
          copyId: report.bookCopyId,
          copyBarcode: report.bookCopyAccession,
          libraryName: report.libraryName,
          description: report.description,
          resolution: report.resolution,
        })),
        inventory: {
          totalCopies: copies.length,
          presentCopies: copies.filter((copy) => copy.status !== "LOST").length,
          byLibrary,
        },
      });
    } catch (error) {
      console.error("Error fetching book history:", error);
      res.status(500).json({ error: "Failed to fetch book history" });
    }
  });

  app.post("/api/books/:id/copies", async (req, res) => {
    try {
      const currentUser = await requireLocalAdmin(req, res);
      if (!currentUser) return;
      const bookId = parseInt(req.params.id);
      if (isNaN(bookId)) {
        return res.status(400).json({ error: "Invalid book ID" });
      }

      const book = await storage.getBook(bookId);
      if (!book) {
        return res.status(404).json({ error: "Book not found" });
      }

      const purchaseSchema = z.object({
        quantity: z.number().int().min(1).max(1000),
        acquisitionDate: z.string().nullable().optional(),
        acquisitionSource: z.string().trim().max(200).nullable().optional(),
        unitPrice: z.number().finite().min(0).nullable().optional(),
        shelfLocation: z.string().trim().max(200).nullable().optional(),
      });
      const purchase = purchaseSchema.parse(req.body);

      let acquisitionDate: Date | undefined;
      if (purchase.acquisitionDate) {
        acquisitionDate = new Date(purchase.acquisitionDate);
        if (isNaN(acquisitionDate.getTime())) {
          return res.status(400).json({ error: "Invalid acquisition date" });
        }
      }

      const priceInCents = purchase.unitPrice == null
        ? undefined
        : Math.round(purchase.unitPrice * 100);
      const copies = await storage.createBookCopies(
        bookId,
        purchase.quantity,
        purchase.shelfLocation || undefined,
        acquisitionDate,
        purchase.acquisitionSource || undefined,
        priceInCents,
      );

      logAudit(req, {
        category: "CATALOG",
        action: "BOOK_COPIES_ADDED",
        targetType: "book",
        targetId: String(bookId),
        details: {
          title: book.title,
          isbn: book.isbn,
          copiesCreated: copies.length,
          acquisitionDate: acquisitionDate?.toISOString() || null,
          acquisitionSource: purchase.acquisitionSource || null,
          unitPrice: priceInCents ?? null,
        },
      });

      res.status(201).json({ book, copiesCreated: copies.length });
    } catch (error) {
      if (error instanceof z.ZodError) {
        return res.status(400).json({ error: fromZodError(error).toString() });
      }
      console.error("Error adding book copies:", error);
      res.status(500).json({ error: "Failed to add book copies" });
    }
  });

  app.post("/api/books", async (req, res) => {
    try {
      const currentUser = await requireLocalAdmin(req, res);
      if (!currentUser) return;
      const { quantity, acquisitionDate, acquisitionSource, unitPrice, ...bookData } = req.body;
      
      // Convert acquisitionDate string to Date object if provided
      const parsedAcquisitionDate = acquisitionDate ? new Date(acquisitionDate) : null;
      
      // Convert unit price to cents (integer) if provided
      const priceInCents = unitPrice ? Math.round(parseFloat(unitPrice) * 100) : null;
      
      const validated = insertBookSchema.parse({
        ...bookData,
        isbn: normalizeIsbn(String(bookData.isbn ?? "")),
        acquisitionDate: parsedAcquisitionDate,
      });
      const copyCount = Math.min(Math.max(1, parseInt(quantity) || 1), 1000);

      // Check for duplicate ISBN
      const existing = await storage.getBookByIsbn(validated.isbn);
      if (existing) {
        const existingCopies = await storage.getBookCopiesByBook(existing.id);
        if (existingCopies.length === 0) {
          await storage.createBookCopies(
            existing.id,
            copyCount,
            validated.shelfLocation || undefined,
            parsedAcquisitionDate || undefined,
            acquisitionSource || undefined,
            priceInCents || undefined
          );
          logAudit(req, {
            category: 'CATALOG',
            action: 'BOOK_COPIES_RECOVERED',
            targetType: 'book',
            targetId: String(existing.id),
            details: { title: existing.title, isbn: existing.isbn, copiesCreated: copyCount },
          });
          return res.status(200).json({ ...existing, copiesCreated: copyCount, recovered: true });
        }
        return res.status(400).json({ error: "Book with this ISBN already exists" });
      }
      
      const book = await storage.createBook(validated);
      
      // Create unallocated copies if quantity is specified
      if (copyCount > 0) {
        await storage.createBookCopies(
          book.id, 
          copyCount, 
          validated.shelfLocation || undefined, 
          parsedAcquisitionDate || undefined,
          acquisitionSource || undefined,
          priceInCents || undefined
        );
      }
      
      logAudit(req, { category: 'CATALOG', action: 'BOOK_CREATED', targetType: 'book', targetId: String(book.id), details: { title: book.title, isbn: book.isbn, copiesCreated: copyCount } });
      res.status(201).json({ ...book, copiesCreated: copyCount });
    } catch (error) {
      if (error instanceof z.ZodError) {
        return res.status(400).json({ error: fromZodError(error).toString() });
      }
      console.error("Error creating book:", error);
      res.status(500).json({ error: "Failed to create book" });
    }
  });

  app.patch("/api/books/:id", async (req, res) => {
    try {
      const currentUser = await requireLocalAdmin(req, res);
      if (!currentUser) return;
      const id = parseInt(req.params.id);
      const validated = insertBookSchema.partial().parse({
        ...req.body,
        ...(req.body?.isbn !== undefined
          ? { isbn: normalizeIsbn(String(req.body.isbn ?? "")) }
          : {}),
      });

      if (validated.isbn !== undefined) {
        const existing = await storage.getBookByIsbn(validated.isbn);
        if (existing && existing.id !== id) {
          return res.status(400).json({ error: "Book with this ISBN already exists" });
        }
      }
      
      const book = await storage.updateBook(id, validated);
      
      if (!book) {
        return res.status(404).json({ error: "Book not found" });
      }
      
      logAudit(req, { category: 'CATALOG', action: 'BOOK_UPDATED', targetType: 'book', targetId: String(id), details: { changedFields: Object.keys(validated) } });
      res.json(book);
    } catch (error) {
      if (error instanceof z.ZodError) {
        return res.status(400).json({ error: fromZodError(error).toString() });
      }
      console.error("Error updating book:", error);
      res.status(500).json({ error: "Failed to update book" });
    }
  });

  app.delete("/api/books/:id", async (req, res) => {
    try {
      const currentUser = await requireLocalAdmin(req, res);
      if (!currentUser) return;
      const id = parseInt(req.params.id);
      
      // Check if book has active circulation
      const activeCirc = await storage.getActiveCirculationByBook(id);
      if (activeCirc) {
        return res.status(400).json({ error: "Cannot delete book with active circulation" });
      }
      
      await storage.deleteBook(id);
      logAudit(req, { category: 'CATALOG', action: 'BOOK_DELETED', targetType: 'book', targetId: String(id) });
      res.status(204).send();
    } catch (error) {
      console.error("Error deleting book:", error);
      res.status(500).json({ error: "Failed to delete book" });
    }
  });

  // Book cover upload
  const coverUpload = multer({
    storage: multer.diskStorage({
      destination: (req, file, cb) => {
        cb(null, 'uploads/covers');
      },
      filename: (req, file, cb) => {
        const ext = file.originalname.split('.').pop();
        cb(null, `book-${req.params.id}-${Date.now()}.${ext}`);
      }
    }),
    limits: { fileSize: 5 * 1024 * 1024 },
    fileFilter: (req, file, cb) => {
      const allowedTypes = ['image/jpeg', 'image/png', 'image/webp', 'image/gif'];
      if (allowedTypes.includes(file.mimetype)) {
        cb(null, true);
      } else {
        cb(new Error('Invalid file type. Only JPEG, PNG, WebP, and GIF are allowed.'));
      }
    }
  });

  app.post("/api/books/:id/cover", coverUpload.single("cover"), async (req, res) => {
    try {
      const currentUser = await requireLocalAdmin(req, res);
      if (!currentUser) return;
      const id = parseInt(req.params.id);
      const book = await storage.getBook(id);
      
      if (!book) {
        return res.status(404).json({ error: "Book not found" });
      }
      
      if (!req.file) {
        return res.status(400).json({ error: "No file uploaded" });
      }
      
      const coverUrl = `/uploads/covers/${req.file.filename}`;
      const updatedBook = await storage.updateBook(id, { coverUrl });
      
      res.json({ coverUrl, book: updatedBook });
    } catch (error: any) {
      console.error("Error uploading cover:", error);
      res.status(500).json({ error: error.message || "Failed to upload cover" });
    }
  });

  // Fetch cover from Open Library by ISBN
  app.post("/api/books/:id/cover/fetch", async (req, res) => {
    try {
      const currentUser = await requireLocalAdmin(req, res);
      if (!currentUser) return;
      const id = parseInt(req.params.id);
      const book = await storage.getBook(id);
      
      if (!book) {
        return res.status(404).json({ error: "Book not found" });
      }
      
      if (!book.isbn) {
        return res.status(400).json({ error: "Book has no ISBN to search with" });
      }
      
      // Clean ISBN (remove dashes/spaces)
      const cleanIsbn = book.isbn.replace(/[-\s]/g, '');
      
      // Try Open Library first
      const openLibraryUrl = `https://covers.openlibrary.org/b/isbn/${cleanIsbn}-L.jpg?default=false`;
      
      let imageBuffer: Buffer | null = null;
      let contentType = 'image/jpeg';
      
      // Fetch from Open Library
      const olResponse = await fetch(openLibraryUrl);
      if (olResponse.ok && olResponse.headers.get('content-type')?.startsWith('image/')) {
        imageBuffer = Buffer.from(await olResponse.arrayBuffer());
        contentType = olResponse.headers.get('content-type') || 'image/jpeg';
      }
      
      // If not found, try Google Books API
      if (!imageBuffer) {
        const googleBooksUrl = `https://www.googleapis.com/books/v1/volumes?q=isbn:${cleanIsbn}`;
        const gbResponse = await fetch(googleBooksUrl);
        if (gbResponse.ok) {
          const gbData = await gbResponse.json();
          if (gbData.items?.[0]?.volumeInfo?.imageLinks?.thumbnail) {
            let thumbnailUrl = gbData.items[0].volumeInfo.imageLinks.thumbnail;
            // Get larger image by modifying zoom parameter
            thumbnailUrl = thumbnailUrl.replace('zoom=1', 'zoom=2');
            const imgResponse = await fetch(thumbnailUrl);
            if (imgResponse.ok) {
              imageBuffer = Buffer.from(await imgResponse.arrayBuffer());
              contentType = imgResponse.headers.get('content-type') || 'image/jpeg';
            }
          }
        }
      }

      // If the library and Google Books image services do not have a cover,
      // use the ISBN image served by AbeBooks. This also works when the
      // Google Books API quota is exhausted but the book is still indexed.
      if (!imageBuffer) {
        const abeBooksCoverUrl = `https://pictures.abebooks.com/isbn/${cleanIsbn}-us.jpg`;
        const abeBooksResponse = await fetch(abeBooksCoverUrl, {
          signal: AbortSignal.timeout(8_000),
        });
        if (abeBooksResponse.ok && abeBooksResponse.headers.get('content-type')?.startsWith('image/')) {
          imageBuffer = Buffer.from(await abeBooksResponse.arrayBuffer());
          contentType = abeBooksResponse.headers.get('content-type') || 'image/jpeg';
        }
      }
      
      if (!imageBuffer) {
        return res.status(404).json({ error: "No cover image found for this ISBN" });
      }
      
      // Save the image to disk
      const fs = await import('fs');
      const path = await import('path');
      
      const ext = contentType.includes('png') ? 'png' : 'jpg';
      const filename = `book-${id}-${Date.now()}.${ext}`;
      const filepath = path.join('uploads', 'covers', filename);
      
      // Ensure directory exists
      await fs.promises.mkdir(path.join('uploads', 'covers'), { recursive: true });
      await fs.promises.writeFile(filepath, imageBuffer);
      
      const coverUrl = `/uploads/covers/${filename}`;
      const updatedBook = await storage.updateBook(id, { coverUrl });
      
      res.json({ coverUrl, book: updatedBook, source: 'online' });
    } catch (error: any) {
      console.error("Error fetching cover:", error);
      res.status(500).json({ error: error.message || "Failed to fetch cover" });
    }
  });

  // ===== Users API =====
  app.get("/api/users", async (req, res) => {
    try {
      const currentUser = await requireStaff(req, res);
      if (!currentUser) return;
      const { category } = req.query;
      const search = typeof req.query.search === "string" ? req.query.search.trim().toLowerCase() : "";
      const hasPagination = req.query.limit !== undefined || req.query.offset !== undefined;
      const requestedLimit = Number.parseInt(String(req.query.limit ?? "20"), 10);
      const limit = Number.isFinite(requestedLimit) ? Math.min(Math.max(requestedLimit, 1), 100) : 20;
      const requestedOffset = Number.parseInt(String(req.query.offset ?? "0"), 10);
      const offset = Number.isFinite(requestedOffset) ? Math.max(requestedOffset, 0) : 0;

      const present = async (users: User[]) => {
        const searched = search
          ? users.filter((user) => `${user.name} ${user.email}`.toLowerCase().includes(search))
          : users;
        if (!hasPagination) return presentUsersToStaff(currentUser, searched);
        const pageUsers = searched.slice(offset, offset + limit);
        return {
          users: await presentUsersToStaff(currentUser, pageUsers),
          total: searched.length,
          limit,
          offset,
          hasMore: offset + pageUsers.length < searched.length,
        };
      };

      if (category && (category === 'STAFF' || category === 'PATRON')) {
        const users = await getUsersVisibleToStaff(currentUser, category);
        res.json(await present(users));
      } else {
        const users = await getUsersVisibleToStaff(currentUser);
        res.json(await present(users));
      }
    } catch (error) {
      console.error("Error fetching users:", error);
      res.status(500).json({ error: "Failed to fetch users" });
    }
  });

  app.get("/api/users/search", async (req, res) => {
    try {
      const currentUser = await requireStaff(req, res);
      if (!currentUser) return;
      const q = (req.query.q as string || "").trim();
      const role = req.query.role as string;
      const department = req.query.department as string;
      const status = req.query.status as string || "ACTIVE";
      const limit = Math.min(parseInt(req.query.limit as string) || 20, 50);

      const allUsers = await getUsersVisibleToStaff(currentUser);
      
      let filtered = allUsers.filter(u => {
        if (status && u.status !== status) return false;
        if (role && u.role !== role) return false;
        if (department && u.department !== department) return false;
        if (q) {
          const search = q.toLowerCase();
          return (
            u.name.toLowerCase().includes(search) ||
            u.username.toLowerCase().includes(search) ||
            u.email.toLowerCase().includes(search) ||
            (u.studentId && u.studentId.toLowerCase().includes(search)) ||
            (u.employeeId && u.employeeId.toLowerCase().includes(search)) ||
            (u.externalId && u.externalId.toLowerCase().includes(search)) ||
            (u.phone && u.phone.includes(search))
          );
        }
        return true;
      });

      const totalCount = filtered.length;
      filtered = filtered.slice(0, limit);

      const safeUsers = filtered.map(({ password, ...rest }) => rest);

      res.json({ users: safeUsers, totalCount });
    } catch (error) {
      console.error("Error searching users:", error);
      res.status(500).json({ error: "Failed to search users" });
    }
  });

  app.get("/api/users/:id", async (req, res) => {
    try {
      const currentUser = await requireStaff(req, res);
      if (!currentUser) return;
      const id = parseInt(req.params.id);
      const user = (await getUsersVisibleToStaff(currentUser)).find((candidate) => candidate.id === id);
      
      if (!user) {
        return res.status(404).json({ error: "User not found" });
      }
      
      if (currentUser.role === "ADMIN") {
        return res.json(await toAdminUserView(user));
      }
      const { password, ...safeUser } = user;
      res.json(safeUser);
    } catch (error) {
      console.error("Error fetching user:", error);
      res.status(500).json({ error: "Failed to fetch user" });
    }
  });

  app.post("/api/users", async (req, res) => {
    let createdUserId: number | undefined;
    try {
      const currentUser = await requireLocalAdmin(req, res);
      if (!currentUser) return;
      const validated = insertUserSchema.omit({ password: true }).parse(req.body);
      
      // Check for duplicate username/email
      const existingUsername = await storage.getUserByUsername(validated.username);
      if (existingUsername) {
        return res.status(400).json({ error: "Username already exists" });
      }
      
      const existingEmail = await storage.getUserByEmail(validated.email);
      if (existingEmail) {
        return res.status(400).json({ error: "Email already exists" });
      }
      
      const user = await storage.createUser({ ...validated, password: null });
      createdUserId = user.id;
      const invitation = await sendPasswordSetupInvitation(req, user);
      if (!invitation.sent) {
        await storage.deleteUser(user.id);
        createdUserId = undefined;
        return res.status(502).json({ error: `User was not created because the password setup invitation could not be delivered: ${invitation.error || "delivery failed"}` });
      }

      logAudit(req, { category: 'USER_MANAGEMENT', action: 'USER_CREATED', targetType: 'user', targetId: String(user.id), details: { username: user.username, email: user.email, role: user.role, category: user.category, passwordSetupInvitationSent: true } });
      res.status(201).json({ ...(await toAdminUserView(user)), invitationSent: true });
    } catch (error) {
      if (createdUserId) {
        await storage.deleteUser(createdUserId).catch(() => undefined);
      }
      if (error instanceof z.ZodError) {
        return res.status(400).json({ error: fromZodError(error).toString() });
      }
      console.error("Error creating user:", error);
      res.status(500).json({ error: "Failed to create user" });
    }
  });

  app.post("/api/users/:id/password-setup", async (req, res) => {
    try {
      const currentUser = await requireLocalAdmin(req, res);
      if (!currentUser) return;
      const id = parseInt(req.params.id);
      const user = await storage.getUser(id);
      if (!user) return res.status(404).json({ error: "User not found" });
      if (user.erpIntegrationId) return res.status(400).json({ error: "ERP-managed users do not use local password setup." });
      if (user.password && user.password.trim()) return res.status(409).json({ error: "This user already has a password. No setup invitation is needed." });

      const invitation = await sendPasswordSetupInvitation(req, user);
      if (!invitation.sent) {
        return res.status(502).json({ error: `Password setup invitation could not be delivered: ${invitation.error || "delivery failed"}` });
      }
      logAudit(req, {
        category: "USER_MANAGEMENT",
        action: "PASSWORD_SETUP_INVITATION_RESENT",
        targetType: "user",
        targetId: String(user.id),
        details: { email: user.email },
      });
      res.json({
        success: true,
        email: user.email,
        channels: invitation.attempts.filter((attempt) => attempt.status === "SENT").map((attempt) => attempt.channel),
        sentAt: new Date().toISOString(),
        expiresAt: invitation.expiresAt.toISOString(),
        message: "Password setup invitation sent through the configured notification route",
      });
    } catch (error) {
      console.error("Error sending password setup invitation:", error);
      res.status(500).json({ error: "Failed to send password setup invitation" });
    }
  });

  app.patch("/api/users/:id", async (req, res) => {
    try {
      const currentUser = await requireLocalAdmin(req, res);
      if (!currentUser) return;
      const id = parseInt(req.params.id);
      const validated = insertUserSchema.partial().parse(req.body);
      
      const user = await storage.updateUser(id, validated);
      
      if (!user) {
        return res.status(404).json({ error: "User not found" });
      }
      
      logAudit(req, { category: 'USER_MANAGEMENT', action: 'USER_UPDATED', targetType: 'user', targetId: String(id), details: { changedFields: Object.keys(validated) } });
      res.json(await toAdminUserView(user));
    } catch (error) {
      if (error instanceof z.ZodError) {
        return res.status(400).json({ error: fromZodError(error).toString() });
      }
      console.error("Error updating user:", error);
      res.status(500).json({ error: "Failed to update user" });
    }
  });

  app.patch("/api/users/:id/module-restrictions", async (req, res) => {
    const currentUser = await requireLocalAdmin(req, res);
    if (!currentUser) return;
    const id = Number(req.params.id);
    const target = await storage.getUser(id);
    if (!target) return res.status(404).json({ error: "User not found" });
    if (target.category !== "STAFF" || (target.role === "ADMIN" && !target.erpIntegrationId)) {
      return res.status(403).json({ error: "Permissions can only be restricted for non-local-admin staff" });
    }
    const restrictions = req.body?.moduleRestrictions;
    const knownModules = new Set(STAFF_MODULES.map(module => module.id));
    if (!Array.isArray(restrictions) || restrictions.some((id: unknown) => typeof id !== "string" || !knownModules.has(id as any))) {
      return res.status(400).json({ error: "Choose valid staff modules" });
    }
    const moduleRestrictions = Array.from(new Set(restrictions as string[]));
    const updated = await storage.updateUser(id, { moduleRestrictions });
    if (!updated) return res.status(404).json({ error: "User not found" });
    logAudit(req, {
      category: "USER_MANAGEMENT",
      action: "USER_MODULE_RESTRICTIONS_UPDATED",
      targetType: "user",
      targetId: String(id),
      details: { moduleRestrictions },
    });
    res.json({ moduleRestrictions: updated.moduleRestrictions });
  });

  app.delete("/api/users/:id", async (req, res) => {
    try {
      const currentUser = await requireLocalAdmin(req, res);
      if (!currentUser) return;
      const id = parseInt(req.params.id);
      const deleted = await storage.deleteUser(id);
      
      if (!deleted) {
        return res.status(404).json({ error: "User not found" });
      }
      
      logAudit(req, { category: 'USER_MANAGEMENT', action: 'USER_DELETED', targetType: 'user', targetId: String(id) });
      res.status(204).send();
    } catch (error) {
      console.error("Error deleting user:", error);
      res.status(500).json({ error: "Failed to delete user" });
    }
  });

  // ===== Circulation API =====
  app.get("/api/circulation", async (req, res) => {
    try {
      const currentUser = await requireStaff(req, res);
      if (!currentUser) return;

      const { userId, enrich } = req.query;

      let circulations = (userId && typeof userId === 'string')
        ? await storage.getCirculationByUser(parseInt(userId))
        : await storage.getAllCirculation();

      if (currentUser.role !== 'ADMIN') {
        const memberships = await storage.getMembershipsByUser(currentUser.id);
        const assignedLibraryIds = new Set(
          memberships.filter(m => m.isActive).map(m => m.libraryId),
        );
        circulations = circulations.filter(c =>
          c.libraryId !== null && assignedLibraryIds.has(c.libraryId),
        );
      }

      if (enrich !== 'true') {
        return res.json(circulations);
      }

      const [allBooks, allCopies, allLibraries] = await Promise.all([
        storage.getAllBooks(),
        storage.getAllBookCopies(),
        storage.getAllLibraries(),
      ]);
      const bookMap = new Map(allBooks.map(book => [book.id, book]));
      const copyMap = new Map(allCopies.map(copy => [copy.id, copy]));
      const libraryMap = new Map(allLibraries.map(library => [library.id, library]));

      // Enrich active rows with accrued fine info using date-aware policy resolution
      const enriched = await Promise.all(circulations.map(async (c) => {
        const book = bookMap.get(c.bookId);
        const copy = c.bookCopyId ? copyMap.get(c.bookCopyId) : undefined;
        if (c.status === 'RETURNED') {
          const finePaid = c.finePaidAmount ?? 0;
          const fineWaived = c.fineWaivedAmount ?? 0;
          const fineOutstanding = Math.max(0, (c.fineAmount ?? 0) - finePaid - fineWaived);
          const damageOutstanding = Math.max(0, (c.damageCost ?? 0) - (c.damagePaidAmount ?? 0) - (c.damageWaivedAmount ?? 0));
          return {
            ...c,
            bookTitle: book?.title || null,
            bookAuthor: book?.author || null,
            bookIsbn: book?.isbn || null,
            copySSN: copy?.userDefinedSSN || copy?.internalSSN || null,
            copyInternalSSN: copy?.internalSSN || null,
            copyUserDefinedSSN: copy?.userDefinedSSN || null,
            copyBarcode: copy?.barcode || null,
            copyAccessionNumber: copy?.accessionNumber || null,
            libraryName: c.libraryId ? libraryMap.get(c.libraryId)?.name || null : "Unallocated",
            accruedFine: c.fineAmount ?? 0,
            daysOverdue: 0,
            isOverdue: false,
            fineOutstanding,
            damageOutstanding,
          };
        }
        const calc = await computeAccruedFine(c);
        const fineOutstanding = Math.max(0, calc.fineCents - (c.finePaidAmount ?? 0) - (c.fineWaivedAmount ?? 0));
        return {
          ...c,
          bookTitle: book?.title || null,
          bookAuthor: book?.author || null,
          bookIsbn: book?.isbn || null,
          copySSN: copy?.userDefinedSSN || copy?.internalSSN || null,
          copyInternalSSN: copy?.internalSSN || null,
          copyUserDefinedSSN: copy?.userDefinedSSN || null,
          copyBarcode: copy?.barcode || null,
          copyAccessionNumber: copy?.accessionNumber || null,
          libraryName: c.libraryId ? libraryMap.get(c.libraryId)?.name || null : "Unallocated",
          accruedFine: calc.fineCents,
          daysOverdue: calc.daysOverdue,
          isOverdue: calc.isOverdue,
          fineOutstanding,
          damageOutstanding: 0,
        };
      }));
      res.json(enriched);
    } catch (error) {
      console.error("Error fetching circulation:", error);
      res.status(500).json({ error: "Failed to fetch circulation records" });
    }
  });

  app.get("/api/me/library-account", async (req, res) => {
    try {
      const currentUser = await requireAuthenticatedUser(req, res);
      if (!currentUser) return;
      if (currentUser.category !== "PATRON") {
        return res.status(403).json({ error: "Patron access required" });
      }

      const records = await storage.getCirculationByUser(currentUser.id);
      const enriched = await Promise.all(records.map(async (record) => {
        const [book, copy, library, accrued] = await Promise.all([
          storage.getBook(record.bookId),
          record.bookCopyId ? storage.getBookCopy(record.bookCopyId) : Promise.resolve(undefined),
          record.libraryId ? storage.getLibrary(record.libraryId) : Promise.resolve(undefined),
          computeAccruedFine(record),
        ]);
        const fineOutstanding = Math.max(
          Math.max(record.fineAmount || 0, accrued.fineCents) -
            (record.finePaidAmount || 0) -
            (record.fineWaivedAmount || 0),
          0,
        );
        const damageOutstanding = Math.max(
          (record.damageCost || 0) -
            (record.damagePaidAmount || 0) -
            (record.damageWaivedAmount || 0),
          0,
        );
        return {
          ...record,
          bookTitle: book?.title || "Unknown title",
          bookAuthor: book?.author || "Unknown author",
          coverUrl: book?.coverUrl || null,
          copyBarcode: copy?.barcode || null,
          copyAccessionNumber: copy?.accessionNumber || null,
          libraryName: library?.name || null,
          fineOutstanding,
          damageOutstanding,
          totalOutstanding: fineOutstanding + damageOutstanding,
          daysOverdue: accrued.daysOverdue,
          isOverdue: accrued.isOverdue,
        };
      }));
      const activeLoans = enriched.filter((record) => record.status === "ACTIVE" || record.status === "OVERDUE");
      const history = enriched
        .filter((record) => record.status !== "ACTIVE" && record.status !== "OVERDUE")
        .sort((a, b) => new Date(b.returnDate || b.checkoutDate).getTime() - new Date(a.returnDate || a.checkoutDate).getTime());
      const totalOutstanding = enriched.reduce((sum, record) => sum + record.totalOutstanding, 0);

      res.json({
        user: {
          id: currentUser.id,
          name: currentUser.name,
          studentId: currentUser.studentId,
          role: currentUser.role,
        },
        summary: {
          activeLoans: activeLoans.length,
          overdueLoans: activeLoans.filter((record) => record.isOverdue || record.status === "OVERDUE").length,
          totalOutstanding,
          historyCount: history.length,
        },
        activeLoans,
        history,
      });
    } catch (error) {
      console.error("Error fetching patron library account:", error);
      res.status(500).json({ error: "Failed to fetch library account" });
    }
  });

  app.get("/api/me/reservation-libraries", async (req, res) => {
    try {
      const currentUser = await requireAuthenticatedUser(req, res);
      if (!currentUser) return;
      if (currentUser.category !== "PATRON") {
        return res.status(403).json({ error: "Patron access required" });
      }
      const libraries = await storage.getAllLibraries();
      const activeLibraries = libraries.filter((library) => library.isActive);
      res.json(await Promise.all(activeLibraries.map(async ({ id, name, code }) => ({
        id,
        name,
        code,
        reservationDays: await resolveLibraryReservationDays(id),
      }))));
    } catch (error) {
      console.error("Error fetching reservation libraries:", error);
      res.status(500).json({ error: "Failed to fetch reservation libraries" });
    }
  });

  app.get("/api/circulation/book-lookup", async (req, res) => {
    try {
      const currentUser = await requireStaff(req, res);
      if (!currentUser) return;
      const identifier = String(req.query.identifier || "").trim();
      if (!identifier) {
        return res.status(400).json({ error: "ISBN, SSN, or barcode is required" });
      }

      const normalizedIdentifier = identifier.replace(/[-\s]/g, "").toLowerCase();
      const allBooks = await storage.getAllBooks();
      const book = allBooks.find((candidate) =>
        candidate.isbn.replace(/[-\s]/g, "").toLowerCase() === normalizedIdentifier
      );

      if (book) {
        return res.json({ book, copy: null });
      }

      const copy = await storage.getBookCopyByIdentifier(identifier);
      if (!copy) {
        return res.status(404).json({ error: "No book found with that ISBN, SSN, or barcode" });
      }

      const copyBook = await storage.getBook(copy.bookId);
      if (!copyBook) {
        return res.status(404).json({ error: "The scanned copy is not linked to a book" });
      }

      res.json({ book: copyBook, copy });
    } catch (error) {
      console.error("Error looking up circulation book:", error);
      res.status(500).json({ error: "Failed to look up book" });
    }
  });

  app.post("/api/circulation/checkout", async (req, res) => {
    try {
      const issuingUser = await requireStaff(req, res);
      if (!issuingUser) return;

      const body = {
        ...req.body,
        dueDate: req.body.dueDate ? new Date(req.body.dueDate) : undefined,
        returnDate: req.body.returnDate ? new Date(req.body.returnDate) : undefined,
      };
      const validated = insertCirculationSchema.parse(body);

      // Library validation
      if (!validated.libraryId) {
        return res.status(400).json({ error: "Library selection is required for checkout" });
      }

      const library = await storage.getLibrary(validated.libraryId);
      if (!library) {
        return res.status(404).json({ error: "Selected library not found" });
      }

      // Enforce library assignment rules
      if (issuingUser.role === 'ADMIN') {
        // Admin must explicitly select a library (already validated above)
      } else {
        // Non-admin staff must be assigned to the library they're issuing from
        const memberships = await storage.getMembershipsByUser(issuingUser.id);
        const assignedLibraryIds = memberships.filter(m => m.isActive).map(m => m.libraryId);
        if (!assignedLibraryIds.includes(validated.libraryId)) {
          return res.status(403).json({ error: "You can only issue books from your assigned library" });
        }
      }
      
      // Check if book is available
      const book = await storage.getBook(validated.bookId);
      if (!book) {
        return res.status(404).json({ error: "Book not found" });
      }
      
      if (book.status !== 'AVAILABLE') {
        return res.status(400).json({ error: "Book is not available for checkout" });
      }
      
      // Check book copy status if a specific copy is being checked out
      if (validated.bookCopyId) {
        const copy = await storage.getBookCopy(validated.bookCopyId);
        if (!copy) {
          return res.status(404).json({ error: "Book copy not found" });
        }

        // Ensure the copy belongs to the selected library
        if (copy.libraryId !== validated.libraryId) {
          return res.status(400).json({ error: "This copy does not belong to the selected library" });
        }
        
        // Prevent checkout for non-available copies
        const nonIssuableStatuses = ['RESERVED', 'DAMAGED', 'LOST', 'IN_TRANSIT', 'CHECKED_OUT'];
        if (nonIssuableStatuses.includes(copy.status)) {
          const statusMessages: Record<string, string> = {
            'RESERVED': 'This copy is reserved for in-library use only and cannot be issued',
            'DAMAGED': 'This copy is marked as damaged and cannot be issued',
            'LOST': 'This copy is marked as lost and cannot be issued',
            'IN_TRANSIT': 'This copy is in transit and cannot be issued',
            'CHECKED_OUT': 'This copy is already checked out'
          };
          return res.status(400).json({ error: statusMessages[copy.status] || 'This copy cannot be issued' });
        }
      }
      
      const checkoutUser = await storage.getUser(validated.userId);
      if (!checkoutUser) {
        return res.status(404).json({ error: "User not found" });
      }
      if (checkoutUser.status === 'INACTIVE') {
        return res.status(403).json({ error: "This member is inactive and cannot checkout books" });
      }

      // Check for active circulation
      const activeCirc = await storage.getActiveCirculationByBook(validated.bookId);
      if (activeCirc) {
        return res.status(400).json({ error: "Book is already checked out" });
      }
      
      // Create circulation record with libraryId
      const circulation = await storage.createCirculation(validated);
      
      // Update book status
      await storage.updateBook(validated.bookId, { status: 'CHECKED_OUT' });

      // Update copy status if specific copy selected
      if (validated.bookCopyId) {
        await storage.updateBookCopy(validated.bookCopyId, { status: 'CHECKED_OUT' });
      }
      
      logAudit(req, { category: 'CIRCULATION', action: 'CHECKOUT', targetType: 'circulation', targetId: String(circulation.id), details: { bookId: validated.bookId, bookTitle: book.title, userId: validated.userId, bookCopyId: validated.bookCopyId, libraryId: validated.libraryId, libraryName: library.name } });
      res.status(201).json(circulation);
    } catch (error) {
      if (error instanceof z.ZodError) {
        return res.status(400).json({ error: fromZodError(error).toString() });
      }
      console.error("Error checking out book:", error);
      res.status(500).json({ error: "Failed to checkout book" });
    }
  });

  app.post("/api/circulation/checkout-batch", async (req, res) => {
    try {
      const issuingUser = await requireStaff(req, res);
      if (!issuingUser) return;

      if (!Array.isArray(req.body?.items) || req.body.items.length === 0) {
        return res.status(400).json({ error: "At least one book is required for checkout" });
      }
      if (req.body.items.length > 50) {
        return res.status(400).json({ error: "You can issue at most 50 books at once" });
      }

      const validatedItems = req.body.items.map((item: any) => insertCirculationSchema.parse({
        ...item,
        dueDate: item.dueDate ? new Date(item.dueDate) : undefined,
        returnDate: item.returnDate ? new Date(item.returnDate) : undefined,
      }));

      const firstItem = validatedItems[0];
      if (!firstItem.libraryId) {
        return res.status(400).json({ error: "Library selection is required for checkout" });
      }
      if (validatedItems.some((item: any) => item.userId !== firstItem.userId || item.libraryId !== firstItem.libraryId)) {
        return res.status(400).json({ error: "All books in a batch must use the same member and library" });
      }

      const duplicateBookIds = new Set<number>();
      const duplicateCopyIds = new Set<number>();
      for (const item of validatedItems) {
        if (duplicateBookIds.has(item.bookId)) {
          return res.status(400).json({ error: "The same book cannot be added more than once to one checkout" });
        }
        duplicateBookIds.add(item.bookId);
        if (item.bookCopyId) {
          if (duplicateCopyIds.has(item.bookCopyId)) {
            return res.status(400).json({ error: "The same book copy cannot be added more than once to one checkout" });
          }
          duplicateCopyIds.add(item.bookCopyId);
        }
      }

      const library = await storage.getLibrary(firstItem.libraryId);
      if (!library) {
        return res.status(404).json({ error: "Selected library not found" });
      }

      if (issuingUser.role !== 'ADMIN') {
        const memberships = await storage.getMembershipsByUser(issuingUser.id);
        const assignedLibraryIds = memberships.filter(m => m.isActive).map(m => m.libraryId);
        if (!assignedLibraryIds.includes(firstItem.libraryId)) {
          return res.status(403).json({ error: "You can only issue books from your assigned library" });
        }
      }

      const checkoutUser = await storage.getUser(firstItem.userId);
      if (!checkoutUser) {
        return res.status(404).json({ error: "User not found" });
      }
      if (checkoutUser.status === 'INACTIVE') {
        return res.status(403).json({ error: "This member is inactive and cannot checkout books" });
      }

      const booksForCheckout = [];
      for (const item of validatedItems) {
        const book = await storage.getBook(item.bookId);
        if (!book) {
          return res.status(404).json({ error: `Book #${item.bookId} not found` });
        }
        if (book.status !== 'AVAILABLE') {
          return res.status(400).json({ error: `"${book.title}" is not available for checkout` });
        }

        if (item.bookCopyId) {
          const copy = await storage.getBookCopy(item.bookCopyId);
          if (!copy) {
            return res.status(404).json({ error: `Book copy for "${book.title}" not found` });
          }
          if (copy.bookId !== item.bookId) {
            return res.status(400).json({ error: `The selected copy does not belong to "${book.title}"` });
          }
          if (copy.libraryId !== item.libraryId) {
            return res.status(400).json({ error: `The selected copy for "${book.title}" does not belong to the selected library` });
          }
          const nonIssuableStatuses = ['RESERVED', 'DAMAGED', 'LOST', 'IN_TRANSIT', 'CHECKED_OUT'];
          if (nonIssuableStatuses.includes(copy.status)) {
            return res.status(400).json({ error: `The selected copy for "${book.title}" cannot be issued because it is ${copy.status.toLowerCase().replace("_", " ")}` });
          }
        }

        const activeCirc = await storage.getActiveCirculationByBook(item.bookId);
        if (activeCirc) {
          return res.status(400).json({ error: `"${book.title}" is already checked out` });
        }
        booksForCheckout.push(book);
      }

      const created = [];
      for (let index = 0; index < validatedItems.length; index++) {
        const item = validatedItems[index];
        const book = booksForCheckout[index];
        const record = await storage.createCirculation(item);
        await storage.updateBook(item.bookId, { status: 'CHECKED_OUT' });
        if (item.bookCopyId) {
          await storage.updateBookCopy(item.bookCopyId, { status: 'CHECKED_OUT' });
        }
        logAudit(req, {
          category: 'CIRCULATION',
          action: 'CHECKOUT',
          targetType: 'circulation',
          targetId: String(record.id),
          details: {
            bookId: item.bookId,
            bookTitle: book.title,
            userId: item.userId,
            bookCopyId: item.bookCopyId,
            libraryId: item.libraryId,
            libraryName: library.name,
            batchCheckout: true,
          },
        });
        created.push(record);
      }

      res.status(201).json(created);
    } catch (error) {
      if (error instanceof z.ZodError) {
        return res.status(400).json({ error: fromZodError(error).toString() });
      }
      console.error("Error checking out books in batch:", error);
      res.status(500).json({ error: "Failed to checkout books" });
    }
  });

  // Fine preview for a circulation (used by return modal & circulation list)
  app.get("/api/circulation/:id/fine-preview", async (req, res) => {
    try {
      const staff = await requireStaff(req, res); if (!staff) return;
      const id = parseInt(req.params.id);
      const circ = await storage.getCirculation(id);
      if (!circ) return res.status(404).json({ error: "Circulation record not found" });
      const summary = await getCirculationFineSummary(circ);
      const payments = await storage.getFinePaymentsByCirculation(id);
      const book = await storage.getBook(circ.bookId);
      res.json({ ...summary, payments, bookUnitPrice: book?.unitPrice ?? null });
    } catch (error) {
      console.error("Error computing fine preview:", error);
      res.status(500).json({ error: "Failed to compute fine preview" });
    }
  });

  const returnBodySchema = z.object({
    damageCost: z.number().int().nonnegative().optional().default(0),
    damageNotes: z.string().optional(),
    payments: z.array(z.object({
      paymentMethodId: z.number().int().positive(),
      amount: z.number().int().positive(),
      paymentType: z.enum(['FINE', 'DAMAGE']).default('FINE'),
      referenceNumber: z.string().optional(),
      notes: z.string().optional(),
    })).optional().default([]),
    waiveFineAmount: z.number().int().nonnegative().optional().default(0),
    waiveDamageAmount: z.number().int().nonnegative().optional().default(0),
    waiveReason: z.string().optional(),
  });

  app.post("/api/circulation/:id/return", async (req, res) => {
    try {
      const currentUser = await requireStaff(req, res);
      if (!currentUser) return;
      const isAdmin = currentUser.role === 'ADMIN';

      const id = parseInt(req.params.id);
      const circ = await storage.getCirculation(id);
      if (!circ) return res.status(404).json({ error: "Circulation record not found" });
      if (circ.status === 'RETURNED') return res.status(400).json({ error: "This book has already been returned" });

      const body = returnBodySchema.parse(req.body || {});
      const returnDate = new Date();

      // Compute fine using the date-aware (versioned) policy resolution
      const library = circ.libraryId ? await storage.getLibrary(circ.libraryId) : null;
      const calc = await computeAccruedFine({ ...circ, returnDate });
      const fineAmount = calc.fineCents;
      const isOverdue = calc.isOverdue;
      const daysOverdue = calc.daysOverdue;
      const damageCost = body.damageCost || 0;

      // Validate that payments don't exceed assessed amounts
      const finePayTotal = body.payments.filter(p => p.paymentType === 'FINE').reduce((s, p) => s + p.amount, 0);
      const damagePayTotal = body.payments.filter(p => p.paymentType === 'DAMAGE').reduce((s, p) => s + p.amount, 0);

      const waiveFine = isAdmin ? (body.waiveFineAmount || 0) : 0;
      const waiveDamage = isAdmin ? (body.waiveDamageAmount || 0) : 0;

      if (finePayTotal + waiveFine > fineAmount) {
        return res.status(400).json({ error: `Fine payment + waiver (${finePayTotal + waiveFine}) cannot exceed fine amount (${fineAmount})` });
      }
      if (damagePayTotal + waiveDamage > damageCost) {
        return res.status(400).json({ error: `Damage payment + waiver (${damagePayTotal + waiveDamage}) cannot exceed damage cost (${damageCost})` });
      }

      // Validate payment methods exist
      for (const p of body.payments) {
        const pm = await storage.getPaymentMethod(p.paymentMethodId);
        if (!pm || !pm.isActive) {
          return res.status(400).json({ error: `Invalid or inactive payment method id ${p.paymentMethodId}` });
        }
      }

      // Determine fine status
      const fineRemaining = fineAmount - finePayTotal - waiveFine;
      let fineStatus: 'OUTSTANDING' | 'PAID' | 'WAIVED' | 'PARTIALLY_PAID' = 'OUTSTANDING';
      if (fineAmount === 0) {
        fineStatus = 'PAID';
      } else if (fineRemaining === 0) {
        fineStatus = waiveFine > 0 && finePayTotal === 0 ? 'WAIVED' : 'PAID';
      } else if (finePayTotal > 0 || waiveFine > 0) {
        fineStatus = 'PARTIALLY_PAID';
      }

      const damageRemaining = damageCost - damagePayTotal - waiveDamage;
      let damageStatus: 'NONE' | 'OUTSTANDING' | 'PAID' | 'WAIVED' | 'PARTIALLY_PAID' = 'NONE';
      if (damageCost === 0) {
        damageStatus = 'NONE';
      } else if (damageRemaining === 0) {
        damageStatus = waiveDamage > 0 && damagePayTotal === 0 ? 'WAIVED' : 'PAID';
      } else if (damagePayTotal > 0 || waiveDamage > 0) {
        damageStatus = 'PARTIALLY_PAID';
      } else {
        damageStatus = 'OUTSTANDING';
      }

      // Update circulation
      const updated = await storage.updateCirculation(id, {
        returnDate,
        status: 'RETURNED',
        fineAmount,
        fineStatus,
        finePaidAmount: finePayTotal,
        fineWaivedAmount: waiveFine,
        damageCost,
        damageStatus,
        damagePaidAmount: damagePayTotal,
        damageWaivedAmount: waiveDamage,
        damageNotes: body.damageNotes || null,
      } as any);

      // Persist fine payments
      for (const p of body.payments) {
        await storage.createFinePayment({
          circulationId: id,
          paymentType: p.paymentType,
          amount: p.amount,
          paymentMethodId: p.paymentMethodId,
          collectedBy: currentUser.id,
          referenceNumber: p.referenceNumber || null,
          notes: p.notes || null,
        } as any);
      }

      // If non-admin and a waiver was requested but not applied, create waiver requests
      const requestedFineWaive = !isAdmin ? (body.waiveFineAmount || 0) : 0;
      const requestedDamageWaive = !isAdmin ? (body.waiveDamageAmount || 0) : 0;
      if (requestedFineWaive > 0) {
        const wr = await storage.createFineWaiverRequest({
          circulationId: id,
          requestType: 'FINE',
          requestedAmount: requestedFineWaive,
          reason: body.waiveReason || 'Waiver requested at return',
          requestedBy: currentUser.id,
        } as any);
        logAudit(req, { category: 'FINES', action: 'WAIVER_REQUESTED', targetType: 'fine_waiver_request', targetId: String(wr.id), details: { circulationId: id, type: 'FINE', amount: requestedFineWaive } });
      }
      if (requestedDamageWaive > 0) {
        const wr = await storage.createFineWaiverRequest({
          circulationId: id,
          requestType: 'DAMAGE',
          requestedAmount: requestedDamageWaive,
          reason: body.waiveReason || 'Damage waiver requested at return',
          requestedBy: currentUser.id,
        } as any);
        logAudit(req, { category: 'FINES', action: 'WAIVER_REQUESTED', targetType: 'fine_waiver_request', targetId: String(wr.id), details: { circulationId: id, type: 'DAMAGE', amount: requestedDamageWaive } });
      }

      // Update book/copy status
      await storage.updateBook(circ.bookId, { status: 'AVAILABLE' });
      if (circ.bookCopyId) {
        await storage.updateBookCopy(circ.bookCopyId, { status: damageCost > 0 ? 'DAMAGED' : 'AVAILABLE' });
      }

      // Bridge 1: Auto-create a Lost & Damaged report whenever damage is recorded at return
      if (damageCost > 0) {
        try {
          const ldReport = await storage.createLostDamagedReport({
            type: 'DAMAGED',
            status: 'REPORTED',
            bookId: circ.bookId,
            bookCopyId: circ.bookCopyId ?? null,
            circulationId: id,
            patronId: circ.userId ?? null,
            libraryId: circ.libraryId ?? null,
            reportDate: returnDate,
            description: body.damageNotes || null,
            fineAmount: damageCost,
            finePaidAmount: damagePayTotal,
            fineWaivedAmount: waiveDamage,
            replacementRequired: false,
            replacementCost: 0,
            createdBy: currentUser.id,
            createdByName: currentUser.name,
          } as any);

          await storage.addLostDamagedReportHistory({
            reportId: ldReport.id,
            action: 'REPORT_CREATED',
            toStatus: 'REPORTED',
            notes: `Auto-created from circulation return #${id}. Damage assessed: ${(damageCost / 100).toFixed(2)}.`,
            performedBy: currentUser.id,
            performedByName: currentUser.name,
          });

          // If damage is already fully settled at return time, auto-resolve
          if (damageRemaining <= 0) {
            const resolution = (waiveDamage > 0 && damagePayTotal === 0) ? 'FINE_WAIVED' : 'FINE_RECOVERED';
            await storage.updateLostDamagedReport(ldReport.id, {
              status: 'RESOLVED',
              resolution,
              resolvedAt: returnDate,
              resolvedBy: currentUser.id,
              resolvedNotes: `Auto-resolved at return. Paid: ${(damagePayTotal / 100).toFixed(2)}, Waived: ${(waiveDamage / 100).toFixed(2)}.`,
            } as any);
            await storage.addLostDamagedReportHistory({
              reportId: ldReport.id,
              action: 'REPORT_RESOLVED',
              fromStatus: 'REPORTED',
              toStatus: 'RESOLVED',
              notes: `${resolution === 'FINE_WAIVED' ? 'Damage waived' : 'Damage collected'} in full at return.`,
              performedBy: currentUser.id,
              performedByName: currentUser.name,
            });
          }
        } catch (ldErr) {
          // Non-fatal: log but don't fail the return
          console.error('[lost-damaged] Failed to auto-create report at return:', ldErr);
        }
      }

      logAudit(req, {
        category: 'CIRCULATION',
        action: 'RETURN',
        targetType: 'circulation',
        targetId: String(id),
        details: { bookId: circ.bookId, userId: circ.userId, isOverdue, daysOverdue, fineAmount, finePayTotal, fineWaived: waiveFine, damageCost, damagePayTotal, damageWaived: waiveDamage, libraryId: circ.libraryId }
      });
      if (finePayTotal > 0 || damagePayTotal > 0) {
        logAudit(req, { category: 'FINES', action: 'PAYMENT_COLLECTED', targetType: 'circulation', targetId: String(id), details: { finePayTotal, damagePayTotal, payments: body.payments } });
      }
      if (waiveFine > 0 || waiveDamage > 0) {
        logAudit(req, { category: 'FINES', action: 'WAIVED_BY_ADMIN', targetType: 'circulation', targetId: String(id), details: { waiveFine, waiveDamage, reason: body.waiveReason } });
      }

      res.json(updated);
    } catch (error) {
      if (error instanceof z.ZodError) {
        return res.status(400).json({ error: fromZodError(error).toString() });
      }
      console.error("Error returning book:", error);
      res.status(500).json({ error: "Failed to return book" });
    }
  });

  app.post("/api/circulation/return-batch", async (req, res) => {
    try {
      const currentUser = await requireStaff(req, res);
      if (!currentUser) return;

      const body = z.object({
        circulationIds: z.array(z.number().int().positive()).min(1, "At least one circulation is required").max(50, "You can return at most 50 books at once"),
      }).parse(req.body || {});
      const uniqueIds = Array.from(new Set(body.circulationIds));
      const succeeded: Array<{ circulationId: number; circulation: any }> = [];
      const failed: Array<{ circulationId: number; error: string }> = [];

      // Process each item independently so one stale scan cannot hide successful returns.
      for (const id of uniqueIds) {
        try {
          const circ = await storage.getCirculation(id);
          if (!circ) throw new Error("Circulation record not found");
          if (circ.status === 'RETURNED') throw new Error("This book has already been returned");

          const returnDate = new Date();
          const calc = await computeAccruedFine({ ...circ, returnDate });
          const updated = await storage.updateCirculation(id, {
            returnDate,
            status: 'RETURNED',
            fineAmount: calc.fineCents,
            fineStatus: calc.fineCents === 0 ? 'PAID' : 'OUTSTANDING',
            finePaidAmount: 0,
            fineWaivedAmount: 0,
            damageCost: 0,
            damageStatus: 'NONE',
            damagePaidAmount: 0,
            damageWaivedAmount: 0,
          } as any);
          if (!updated) throw new Error("The circulation could not be updated");

          await storage.updateBook(circ.bookId, { status: 'AVAILABLE' });
          if (circ.bookCopyId) {
            await storage.updateBookCopy(circ.bookCopyId, { status: 'AVAILABLE' });
          }

          logAudit(req, {
            category: 'CIRCULATION',
            action: 'RETURN',
            targetType: 'circulation',
            targetId: String(id),
            details: {
              bookId: circ.bookId,
              userId: circ.userId,
              isOverdue: calc.isOverdue,
              daysOverdue: calc.daysOverdue,
              fineAmount: calc.fineCents,
              finePayTotal: 0,
              fineWaived: 0,
              damageCost: 0,
              damagePayTotal: 0,
              damageWaived: 0,
              libraryId: circ.libraryId,
              batchReturn: true,
            },
          });
          succeeded.push({ circulationId: id, circulation: updated });
        } catch (error) {
          const message = error instanceof Error ? error.message : "Failed to return this book";
          failed.push({ circulationId: id, error: message });
        }
      }

      res.json({ succeeded, failed });
    } catch (error) {
      if (error instanceof z.ZodError) {
        return res.status(400).json({ error: fromZodError(error).toString() });
      }
      console.error("Error returning books in batch:", error);
      res.status(500).json({ error: "Failed to return books" });
    }
  });

  // Collect fine after the fact (for already returned circulations with outstanding fine/damage)
  app.post("/api/circulation/:id/collect-fine", async (req, res) => {
    try {
      const currentUser = await requireStaff(req, res);
      if (!currentUser) return;
      const isAdmin = currentUser.role === 'ADMIN';

      const id = parseInt(req.params.id);
      const circ = await storage.getCirculation(id);
      if (!circ) return res.status(404).json({ error: "Circulation not found" });

      const body = z.object({
        payments: z.array(z.object({
          paymentMethodId: z.number().int().positive(),
          amount: z.number().int().positive(),
          paymentType: z.enum(['FINE', 'DAMAGE']).default('FINE'),
          referenceNumber: z.string().optional(),
          notes: z.string().optional(),
        })).default([]),
        waiveFineAmount: z.number().int().nonnegative().optional().default(0),
        waiveDamageAmount: z.number().int().nonnegative().optional().default(0),
        waiveReason: z.string().optional(),
      }).parse(req.body || {});

      const summary = await getCirculationFineSummary(circ);
      const finePay = body.payments.filter(p => p.paymentType === 'FINE').reduce((s, p) => s + p.amount, 0);
      const damagePay = body.payments.filter(p => p.paymentType === 'DAMAGE').reduce((s, p) => s + p.amount, 0);
      const waiveFine = isAdmin ? body.waiveFineAmount : 0;
      const waiveDamage = isAdmin ? body.waiveDamageAmount : 0;

      if (finePay + waiveFine > summary.fineOutstanding) {
        return res.status(400).json({ error: "Fine collection exceeds outstanding amount" });
      }
      if (damagePay + waiveDamage > summary.damageOutstanding) {
        return res.status(400).json({ error: "Damage collection exceeds outstanding amount" });
      }

      for (const p of body.payments) {
        const pm = await storage.getPaymentMethod(p.paymentMethodId);
        if (!pm || !pm.isActive) return res.status(400).json({ error: `Invalid payment method ${p.paymentMethodId}` });
        await storage.createFinePayment({
          circulationId: id,
          paymentType: p.paymentType,
          amount: p.amount,
          paymentMethodId: p.paymentMethodId,
          collectedBy: currentUser.id,
          referenceNumber: p.referenceNumber || null,
          notes: p.notes || null,
        } as any);
      }

      const newFinePaid = (circ.finePaidAmount ?? 0) + finePay;
      const newFineWaived = (circ.fineWaivedAmount ?? 0) + waiveFine;
      const newDamagePaid = (circ.damagePaidAmount ?? 0) + damagePay;
      const newDamageWaived = (circ.damageWaivedAmount ?? 0) + waiveDamage;

      const fineRemaining = (summary.assessedFineCents) - newFinePaid - newFineWaived;
      let fineStatus: 'OUTSTANDING' | 'PAID' | 'WAIVED' | 'PARTIALLY_PAID' = 'OUTSTANDING';
      if (summary.assessedFineCents === 0) fineStatus = 'PAID';
      else if (fineRemaining === 0) fineStatus = newFinePaid === 0 ? 'WAIVED' : 'PAID';
      else if (newFinePaid > 0 || newFineWaived > 0) fineStatus = 'PARTIALLY_PAID';

      const damageRemaining = (circ.damageCost ?? 0) - newDamagePaid - newDamageWaived;
      let damageStatus: 'NONE' | 'OUTSTANDING' | 'PAID' | 'WAIVED' | 'PARTIALLY_PAID' = circ.damageStatus ?? 'NONE';
      if ((circ.damageCost ?? 0) > 0) {
        if (damageRemaining === 0) damageStatus = newDamagePaid === 0 ? 'WAIVED' : 'PAID';
        else if (newDamagePaid > 0 || newDamageWaived > 0) damageStatus = 'PARTIALLY_PAID';
        else damageStatus = 'OUTSTANDING';
      }

      const updated = await storage.updateCirculation(id, {
        finePaidAmount: newFinePaid,
        fineWaivedAmount: newFineWaived,
        fineStatus,
        damagePaidAmount: newDamagePaid,
        damageWaivedAmount: newDamageWaived,
        damageStatus,
      } as any);

      logAudit(req, { category: 'FINES', action: 'PAYMENT_COLLECTED', targetType: 'circulation', targetId: String(id), details: { finePay, damagePay, waiveFine, waiveDamage, payments: body.payments } });
      res.json(updated);
    } catch (error) {
      if (error instanceof z.ZodError) return res.status(400).json({ error: fromZodError(error).toString() });
      console.error("Collect fine error:", error);
      res.status(500).json({ error: "Failed to collect fine" });
    }
  });

  // Pending fine cases – all returned circulations with outstanding fine or damage balances
  app.get("/api/circulation/pending-fines", async (req, res) => {
    try {
      const currentUser = await requireStaff(req, res);
      if (!currentUser) return;

      const libraryId = req.query.libraryId ? parseInt(req.query.libraryId as string) : undefined;
      const search = (req.query.search as string | undefined)?.toLowerCase().trim();
      const libraryScope = await getLibraryScopeForStaff(currentUser);
      if (libraryId && libraryScope && !libraryScope.has(libraryId)) {
        return res.status(403).json({ error: "You are not assigned to this library" });
      }

      const allCirc = await storage.getAllCirculation();

      const pending = allCirc.filter(c => {
        if (c.status !== 'RETURNED') return false;
        const fineOut = Math.max(0, (c.fineAmount ?? 0) - (c.finePaidAmount ?? 0) - (c.fineWaivedAmount ?? 0));
        const dmgOut = Math.max(0, (c.damageCost ?? 0) - (c.damagePaidAmount ?? 0) - (c.damageWaivedAmount ?? 0));
        if (fineOut + dmgOut === 0) return false;
        if (libraryScope && (c.libraryId === null || !libraryScope.has(c.libraryId))) return false;
        if (libraryId && c.libraryId !== libraryId) return false;
        return true;
      });

      const byUser: Record<number, any> = {};
      const libCache = new Map<number, any>();
      const bookCache = new Map<number, any>();
      const userCache = new Map<number, any>();

      for (const c of pending) {
        const fineOut = Math.max(0, (c.fineAmount ?? 0) - (c.finePaidAmount ?? 0) - (c.fineWaivedAmount ?? 0));
        const dmgOut = Math.max(0, (c.damageCost ?? 0) - (c.damagePaidAmount ?? 0) - (c.damageWaivedAmount ?? 0));

        if (!byUser[c.userId]) {
          let user = userCache.get(c.userId);
          if (!user) { user = await storage.getUser(c.userId); userCache.set(c.userId, user); }
          byUser[c.userId] = {
            userId: c.userId,
            userName: user?.name || 'Unknown',
            userEmail: user?.email || '',
            userRole: user?.role || '',
            membershipId: (user as any)?.studentId || (user as any)?.employeeId || null,
            totalOutstandingCents: 0,
            circulations: [],
          };
        }

        let book = bookCache.get(c.bookId);
        if (!book) { book = await storage.getBook(c.bookId); bookCache.set(c.bookId, book); }
        let lib = c.libraryId ? libCache.get(c.libraryId) : null;
        if (!lib && c.libraryId) { lib = await storage.getLibrary(c.libraryId); libCache.set(c.libraryId, lib); }

        byUser[c.userId].totalOutstandingCents += fineOut + dmgOut;
        byUser[c.userId].circulations.push({
          circulationId: c.id,
          bookId: c.bookId,
          bookTitle: book?.title || 'Unknown Book',
          bookIsbn: book?.isbn || null,
          libraryId: c.libraryId,
          libraryName: lib?.name || null,
          checkoutDate: c.checkoutDate,
          dueDate: c.dueDate,
          returnDate: c.returnDate,
          fineAmount: c.fineAmount ?? 0,
          finePaidAmount: c.finePaidAmount ?? 0,
          fineWaivedAmount: c.fineWaivedAmount ?? 0,
          fineOutstandingCents: fineOut,
          damageCost: c.damageCost ?? 0,
          damagePaidAmount: c.damagePaidAmount ?? 0,
          damageWaivedAmount: c.damageWaivedAmount ?? 0,
          damageOutstandingCents: dmgOut,
          fineStatus: c.fineStatus,
          damageStatus: c.damageStatus,
          totalOutstandingCents: fineOut + dmgOut,
        });
      }

      let users = Object.values(byUser)
        .filter(u => u.totalOutstandingCents > 0)
        .sort((a: any, b: any) => b.totalOutstandingCents - a.totalOutstandingCents);

      if (search) {
        users = users.filter((u: any) =>
          u.userName.toLowerCase().includes(search) ||
          u.userEmail.toLowerCase().includes(search) ||
          (u.membershipId && String(u.membershipId).toLowerCase().includes(search))
        );
      }

      const grandTotalCents = users.reduce((s: number, u: any) => s + u.totalOutstandingCents, 0);
      res.json({ users, total: users.length, grandTotalCents });
    } catch (error) {
      console.error("Error fetching pending fines:", error);
      res.status(500).json({ error: "Failed to fetch pending fines" });
    }
  });

  // ===== Payment Methods API =====
  app.get("/api/payment-methods", async (req, res) => {
    try {
      const onlyActive = req.query.active === 'true';
      const list = onlyActive ? await storage.getActivePaymentMethods() : await storage.getAllPaymentMethods();
      res.json(list);
    } catch (error) {
      console.error("Error fetching payment methods:", error);
      res.status(500).json({ error: "Failed to fetch payment methods" });
    }
  });

  app.post("/api/payment-methods", async (req, res) => {
    try {
      const currentUser = await requireLocalAdmin(req, res);
      if (!currentUser) return;
      const validated = insertPaymentMethodSchema.parse(req.body);
      const pm = await storage.createPaymentMethod(validated);
      logAudit(req, { category: 'SYSTEM_CONFIG', action: 'PAYMENT_METHOD_CREATED', userId: currentUser.id, userName: currentUser.name, targetType: 'payment_method', targetId: String(pm.id), details: { name: pm.name, code: pm.code } });
      res.status(201).json(pm);
    } catch (error) {
      if (error instanceof z.ZodError) return res.status(400).json({ error: fromZodError(error).toString() });
      console.error("Error creating payment method:", error);
      res.status(500).json({ error: "Failed to create payment method" });
    }
  });

  app.patch("/api/payment-methods/:id", async (req, res) => {
    try {
      const currentUser = await requireLocalAdmin(req, res);
      if (!currentUser) return;
      const id = parseInt(req.params.id);
      const validated = insertPaymentMethodSchema.partial().parse(req.body);
      const pm = await storage.updatePaymentMethod(id, validated);
      if (!pm) return res.status(404).json({ error: "Payment method not found" });
      logAudit(req, { category: 'SYSTEM_CONFIG', action: 'PAYMENT_METHOD_UPDATED', userId: currentUser.id, userName: currentUser.name, targetType: 'payment_method', targetId: String(id), details: { changedFields: Object.keys(validated) } });
      res.json(pm);
    } catch (error) {
      if (error instanceof z.ZodError) return res.status(400).json({ error: fromZodError(error).toString() });
      console.error("Error updating payment method:", error);
      res.status(500).json({ error: "Failed to update payment method" });
    }
  });

  app.delete("/api/payment-methods/:id", async (req, res) => {
    try {
      const currentUser = await requireLocalAdmin(req, res);
      if (!currentUser) return;
      const id = parseInt(req.params.id);
      const ok = await storage.deletePaymentMethod(id);
      if (!ok) return res.status(404).json({ error: "Payment method not found" });
      logAudit(req, { category: 'SYSTEM_CONFIG', action: 'PAYMENT_METHOD_DELETED', userId: currentUser.id, userName: currentUser.name, targetType: 'payment_method', targetId: String(id) });
      res.json({ success: true });
    } catch (error: any) {
      // Likely FK violation
      console.error("Error deleting payment method:", error);
      res.status(400).json({ error: "Cannot delete payment method (it may be referenced by existing payments). Deactivate it instead." });
    }
  });

  // ===== Fine Waiver Requests API =====
  app.get("/api/fine-waiver-requests", async (req, res) => {
    try {
      const currentUser = await requireStaff(req, res);
      if (!currentUser) return;
      const status = (req.query.status as 'PENDING' | 'APPROVED' | 'REJECTED' | undefined);
      const list = await storage.getFineWaiverRequests(status);
      // Enrich
      const enriched = await Promise.all(list.map(async (r) => {
        const circ = await storage.getCirculation(r.circulationId);
        const book = circ ? await storage.getBook(circ.bookId) : null;
        const borrower = circ ? await storage.getUser(circ.userId) : null;
        const requester = await storage.getUser(r.requestedBy);
        const reviewer = r.reviewedBy ? await storage.getUser(r.reviewedBy) : null;
        return {
          ...r,
          bookTitle: book?.title || null,
          borrowerName: borrower?.name || null,
          requesterName: requester?.name || null,
          reviewerName: reviewer?.name || null,
        };
      }));
      res.json(enriched);
    } catch (error) {
      console.error("Error listing waiver requests:", error);
      res.status(500).json({ error: "Failed to list waiver requests" });
    }
  });

  app.post("/api/fine-waiver-requests/:id/approve", async (req, res) => {
    try {
      const currentUser = await requireLocalAdmin(req, res);
      if (!currentUser) return;
      const id = parseInt(req.params.id);
      const wr = await storage.getFineWaiverRequest(id);
      if (!wr) return res.status(404).json({ error: "Waiver request not found" });
      if (wr.status !== 'PENDING') return res.status(400).json({ error: "Request already reviewed" });
      const reviewNotes = (req.body?.reviewNotes as string) || '';

      const circ = await storage.getCirculation(wr.circulationId);
      if (!circ) return res.status(404).json({ error: "Circulation not found" });

      // Re-validate against live outstanding amount; clip overage to prevent over-waiver
      let appliedAmount = wr.requestedAmount;
      if (wr.requestType === 'FINE') {
        const outstanding = Math.max(0, (circ.fineAmount ?? 0) - (circ.finePaidAmount ?? 0) - (circ.fineWaivedAmount ?? 0));
        appliedAmount = Math.min(appliedAmount, outstanding);
        const newWaived = (circ.fineWaivedAmount ?? 0) + appliedAmount;
        const remaining = (circ.fineAmount ?? 0) - (circ.finePaidAmount ?? 0) - newWaived;
        const fineStatus = remaining <= 0 ? ((circ.finePaidAmount ?? 0) === 0 ? 'WAIVED' : 'PAID') : 'PARTIALLY_PAID';
        await storage.updateCirculation(circ.id, { fineWaivedAmount: newWaived, fineStatus } as any);
      } else {
        const outstanding = Math.max(0, (circ.damageCost ?? 0) - (circ.damagePaidAmount ?? 0) - (circ.damageWaivedAmount ?? 0));
        appliedAmount = Math.min(appliedAmount, outstanding);
        const newWaived = (circ.damageWaivedAmount ?? 0) + appliedAmount;
        const remaining = (circ.damageCost ?? 0) - (circ.damagePaidAmount ?? 0) - newWaived;
        const damageStatus = remaining <= 0 ? ((circ.damagePaidAmount ?? 0) === 0 ? 'WAIVED' : 'PAID') : 'PARTIALLY_PAID';
        await storage.updateCirculation(circ.id, { damageWaivedAmount: newWaived, damageStatus } as any);
      }

      const updated = await storage.updateFineWaiverRequest(id, { status: 'APPROVED', reviewedBy: currentUser.id, reviewedAt: new Date(), reviewNotes });
      logAudit(req, { category: 'FINES', action: 'WAIVER_APPROVED', userId: currentUser.id, userName: currentUser.name, targetType: 'fine_waiver_request', targetId: String(id), details: { circulationId: wr.circulationId, requestedAmount: wr.requestedAmount, appliedAmount, type: wr.requestType, reviewNotes } });
      res.json(updated);
    } catch (error) {
      console.error("Error approving waiver:", error);
      res.status(500).json({ error: "Failed to approve waiver" });
    }
  });

  app.post("/api/fine-waiver-requests/:id/reject", async (req, res) => {
    try {
      const currentUser = await requireLocalAdmin(req, res);
      if (!currentUser) return;
      const id = parseInt(req.params.id);
      const wr = await storage.getFineWaiverRequest(id);
      if (!wr) return res.status(404).json({ error: "Waiver request not found" });
      if (wr.status !== 'PENDING') return res.status(400).json({ error: "Request already reviewed" });
      const reviewNotes = (req.body?.reviewNotes as string) || '';

      const updated = await storage.updateFineWaiverRequest(id, { status: 'REJECTED', reviewedBy: currentUser.id, reviewedAt: new Date(), reviewNotes });
      logAudit(req, { category: 'FINES', action: 'WAIVER_REJECTED', userId: currentUser.id, userName: currentUser.name, targetType: 'fine_waiver_request', targetId: String(id), details: { circulationId: wr.circulationId, amount: wr.requestedAmount, type: wr.requestType, reviewNotes } });
      res.json(updated);
    } catch (error) {
      console.error("Error rejecting waiver:", error);
      res.status(500).json({ error: "Failed to reject waiver" });
    }
  });

  // ===== Fines & Revenue Report =====
  app.get("/api/reports/fines-revenue", async (req, res) => {
    try {
      const staff = await requireStaff(req, res); if (!staff) return;
      const fromDate = req.query.from ? new Date(req.query.from as string) : undefined;
      let toDate: Date | undefined;
      if (req.query.to) {
        const raw = String(req.query.to);
        toDate = new Date(raw);
        // If a bare YYYY-MM-DD was passed, extend to end-of-day so same-day payments are included
        if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) {
          toDate.setHours(23, 59, 59, 999);
        }
      }
      const libraryId = req.query.libraryId ? parseInt(req.query.libraryId as string) : undefined;
      const paymentMethodId = req.query.methodId ? parseInt(req.query.methodId as string) : undefined;
      const paymentType = (req.query.type as 'FINE' | 'DAMAGE' | undefined);
      const borrowerIdFilter = req.query.userId ? parseInt(req.query.userId as string) : undefined;

      const payments = await storage.getFinePayments({ fromDate, toDate, libraryId, paymentMethodId, paymentType });
      const methods = await storage.getAllPaymentMethods();
      const libraries = await storage.getAllLibraries();
      const methodMap = new Map(methods.map(m => [m.id, m]));
      const libMap = new Map(libraries.map(l => [l.id, l]));

      // Enrich payments with circulation/book/user/library info
      const enrichedAll = await Promise.all(payments.map(async (p) => {
        const circ = await storage.getCirculation(p.circulationId);
        const book = circ ? await storage.getBook(circ.bookId) : null;
        const borrower = circ ? await storage.getUser(circ.userId) : null;
        const collector = await storage.getUser(p.collectedBy);
        const lib = circ?.libraryId ? libMap.get(circ.libraryId) : null;
        return {
          ...p,
          methodName: methodMap.get(p.paymentMethodId)?.name || 'Unknown',
          methodCode: methodMap.get(p.paymentMethodId)?.code || '',
          bookTitle: book?.title || null,
          bookIsbn: book?.isbn || null,
          borrowerName: borrower?.name || null,
          borrowerUserId: borrower?.id ?? null,
          collectorName: collector?.name || null,
          libraryName: lib?.name || null,
          libraryId: circ?.libraryId || null,
        };
      }));
      const enriched = borrowerIdFilter !== undefined
        ? enrichedAll.filter(p => p.borrowerUserId === borrowerIdFilter)
        : enrichedAll;

      // Aggregations
      const totalCollected = enriched.reduce((s, p) => s + p.amount, 0);
      const totalFineCollected = enriched.filter(p => p.paymentType === 'FINE').reduce((s, p) => s + p.amount, 0);
      const totalDamageCollected = enriched.filter(p => p.paymentType === 'DAMAGE').reduce((s, p) => s + p.amount, 0);

      const byMethod: Record<string, { methodId: number; methodName: string; total: number; count: number }> = {};
      enriched.forEach(p => {
        const k = String(p.paymentMethodId);
        if (!byMethod[k]) byMethod[k] = { methodId: p.paymentMethodId, methodName: p.methodName, total: 0, count: 0 };
        byMethod[k].total += p.amount;
        byMethod[k].count++;
      });

      const byLibrary: Record<string, { libraryId: number; libraryName: string; total: number; count: number }> = {};
      enriched.forEach(p => {
        const lid = p.libraryId || 0;
        const k = String(lid);
        if (!byLibrary[k]) byLibrary[k] = { libraryId: lid, libraryName: p.libraryName || 'Unallocated', total: 0, count: 0 };
        byLibrary[k].total += p.amount;
        byLibrary[k].count++;
      });

      // Outstanding totals from circulation table (across all returned items in scope)
      const allCirc = await storage.getAllCirculation();
      const filteredCirc = allCirc.filter(c => {
        if (libraryId && c.libraryId !== libraryId) return false;
        if (fromDate && c.checkoutDate < fromDate) return false;
        if (toDate && c.checkoutDate > toDate) return false;
        return true;
      });

      // For active circulations, compute live accrued fine
      let totalOutstanding = 0;
      let totalWaived = 0;
      for (const c of filteredCirc) {
        if (c.status === 'RETURNED') {
          totalOutstanding += Math.max(0, (c.fineAmount ?? 0) - (c.finePaidAmount ?? 0) - (c.fineWaivedAmount ?? 0));
          totalOutstanding += Math.max(0, (c.damageCost ?? 0) - (c.damagePaidAmount ?? 0) - (c.damageWaivedAmount ?? 0));
        } else {
          const calc = await computeAccruedFine(c);
          totalOutstanding += Math.max(0, calc.fineCents - (c.finePaidAmount ?? 0) - (c.fineWaivedAmount ?? 0));
        }
        totalWaived += (c.fineWaivedAmount ?? 0) + (c.damageWaivedAmount ?? 0);
      }

      // Time series (daily totals)
      const series: Record<string, number> = {};
      enriched.forEach(p => {
        const d = new Date(p.paidAt).toISOString().slice(0, 10);
        series[d] = (series[d] || 0) + p.amount;
      });
      const timeSeries = Object.entries(series).sort(([a], [b]) => a.localeCompare(b)).map(([date, amount]) => ({ date, amount }));

      res.json({
        totals: {
          collected: totalCollected,
          fineCollected: totalFineCollected,
          damageCollected: totalDamageCollected,
          outstanding: totalOutstanding,
          waived: totalWaived,
          paymentCount: enriched.length,
        },
        byMethod: Object.values(byMethod),
        byLibrary: Object.values(byLibrary),
        timeSeries,
        payments: enriched,
      });
    } catch (error) {
      console.error("Error generating fines-revenue report:", error);
      res.status(500).json({ error: "Failed to generate report" });
    }
  });

  // ===== Circulation Report =====
  app.get("/api/reports/circulation", async (req, res) => {
    try {
      const staff = await requireStaff(req, res); if (!staff) return;

      let fromDate: Date | undefined;
      if (req.query.from) {
        fromDate = new Date(String(req.query.from));
        if (isNaN(fromDate.getTime())) return res.status(400).json({ error: "Invalid 'from' date" });
      }
      let toDate: Date | undefined;
      if (req.query.to) {
        const raw = String(req.query.to);
        toDate = new Date(raw);
        if (isNaN(toDate.getTime())) return res.status(400).json({ error: "Invalid 'to' date" });
        if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) toDate.setHours(23, 59, 59, 999);
      }
      let libraryIdFilter: number | undefined;
      if (req.query.libraryId) {
        libraryIdFilter = parseInt(String(req.query.libraryId));
        if (isNaN(libraryIdFilter)) return res.status(400).json({ error: "Invalid libraryId" });
      }
      const statusFilter = req.query.status ? String(req.query.status).toUpperCase() : undefined;
      const userIdFilter = req.query.userId ? parseInt(String(req.query.userId)) : undefined;
      const libraryScope = await getLibraryScopeForStaff(staff);
      if (libraryIdFilter !== undefined && libraryScope && !libraryScope.has(libraryIdFilter)) {
        return res.status(403).json({ error: "You are not assigned to this library" });
      }

      const [allCirc, allBooks, allUsers, allLibraries] = await Promise.all([
        storage.getAllCirculation(),
        storage.getAllBooks(),
        storage.getAllUsers(),
        storage.getAllLibraries(),
      ]);
      const bookMap = new Map(allBooks.map(b => [b.id, b]));
      const userMap = new Map(allUsers.map(u => [u.id, u]));
      const libMap = new Map(allLibraries.map(l => [l.id, l]));
      const now = new Date();

      const filtered = allCirc.filter(c => {
        const d = new Date(c.checkoutDate);
        if (libraryScope && (c.libraryId === null || !libraryScope.has(c.libraryId))) return false;
        if (fromDate && d < fromDate) return false;
        if (toDate && d > toDate) return false;
        if (libraryIdFilter !== undefined && c.libraryId !== libraryIdFilter) return false;
        if (statusFilter && c.status !== statusFilter) return false;
        if (userIdFilter !== undefined && c.userId !== userIdFilter) return false;
        return true;
      });

      const enriched = filtered.map(c => {
        const book = bookMap.get(c.bookId);
        const user = userMap.get(c.userId);
        const lib = c.libraryId ? libMap.get(c.libraryId) : null;
        const isOverdue = c.status === 'ACTIVE' && new Date(c.dueDate) < now;
        const loanDays = c.returnDate
          ? Math.round((new Date(c.returnDate).getTime() - new Date(c.checkoutDate).getTime()) / 86400000)
          : null;
        return {
          id: c.id,
          bookId: c.bookId,
          bookTitle: book?.title || '—',
          bookIsbn: book?.isbn || '',
          author: book?.author || '',
          category: book?.category || '',
          userId: c.userId,
          borrowerName: user?.name || '—',
          borrowerRole: user?.role || '',
          libraryId: c.libraryId,
          libraryName: lib?.name || 'Unallocated',
          checkoutDate: c.checkoutDate,
          dueDate: c.dueDate,
          returnDate: c.returnDate,
          status: c.status,
          renewalCount: c.renewalCount,
          isOverdue,
          loanDays,
          fineAmount: c.fineAmount ?? 0,
          finePaidAmount: c.finePaidAmount ?? 0,
        };
      });

      const totalCheckouts = enriched.length;
      const activeCount = enriched.filter(e => e.status === 'ACTIVE').length;
      const returnedCount = enriched.filter(e => e.status === 'RETURNED').length;
      const overdueCount = enriched.filter(e => e.isOverdue).length;
      const returnedWithDays = enriched.filter(e => e.loanDays !== null);
      const avgLoanDays = returnedWithDays.length
        ? Math.round(returnedWithDays.reduce((s, e) => s + (e.loanDays ?? 0), 0) / returnedWithDays.length)
        : 0;

      // Monthly trend: checkouts by checkout month, returns by return month
      const checkoutsByMonth = new Map<string, number>();
      const returnsByMonth = new Map<string, number>();
      for (const e of enriched) {
        const cm = new Date(e.checkoutDate).toISOString().slice(0, 7);
        checkoutsByMonth.set(cm, (checkoutsByMonth.get(cm) || 0) + 1);
        if (e.returnDate) {
          const rm = new Date(e.returnDate).toISOString().slice(0, 7);
          returnsByMonth.set(rm, (returnsByMonth.get(rm) || 0) + 1);
        }
      }
      const allMonths = Array.from(new Set([
        ...Array.from(checkoutsByMonth.keys()),
        ...Array.from(returnsByMonth.keys()),
      ])).sort();
      const monthlyTrends = allMonths.map(m => ({
        month: m,
        checkouts: checkoutsByMonth.get(m) || 0,
        returns: returnsByMonth.get(m) || 0,
      }));

      // By category
      const catMap = new Map<string, number>();
      for (const e of enriched) {
        const k = e.category || 'Uncategorized';
        catMap.set(k, (catMap.get(k) || 0) + 1);
      }
      const byCategory = Array.from(catMap.entries())
        .map(([category, count]) => ({ category, count }))
        .sort((a, b) => b.count - a.count);

      // By library
      const libStatMap = new Map<number, { libraryId: number; libraryName: string; checkouts: number; returns: number; overdue: number }>();
      for (const e of enriched) {
        const k = e.libraryId ?? 0;
        if (!libStatMap.has(k)) libStatMap.set(k, { libraryId: k, libraryName: e.libraryName, checkouts: 0, returns: 0, overdue: 0 });
        const row = libStatMap.get(k)!;
        row.checkouts++;
        if (e.status === 'RETURNED') row.returns++;
        if (e.isOverdue) row.overdue++;
      }
      const byLibrary = Array.from(libStatMap.values()).sort((a, b) => b.checkouts - a.checkouts);

      // Top books
      const bookStatMap = new Map<number, { bookId: number; title: string; author: string; category: string; checkouts: number }>();
      for (const e of enriched) {
        if (!bookStatMap.has(e.bookId)) bookStatMap.set(e.bookId, { bookId: e.bookId, title: e.bookTitle, author: e.author, category: e.category, checkouts: 0 });
        bookStatMap.get(e.bookId)!.checkouts++;
      }
      const topBooks = Array.from(bookStatMap.values()).sort((a, b) => b.checkouts - a.checkouts).slice(0, 10);

      // Top borrowers
      const borrowerMap = new Map<number, { userId: number; name: string; role: string; checkouts: number; overdue: number }>();
      for (const e of enriched) {
        if (!borrowerMap.has(e.userId)) borrowerMap.set(e.userId, { userId: e.userId, name: e.borrowerName, role: e.borrowerRole, checkouts: 0, overdue: 0 });
        const row = borrowerMap.get(e.userId)!;
        row.checkouts++;
        if (e.isOverdue) row.overdue++;
      }
      const topBorrowers = Array.from(borrowerMap.values()).sort((a, b) => b.checkouts - a.checkouts).slice(0, 10);

      res.json({
        totals: { totalCheckouts, activeCount, returnedCount, overdueCount, avgLoanDays },
        monthlyTrends,
        byCategory,
        byLibrary,
        topBooks,
        topBorrowers,
        records: enriched,
      });
    } catch (error) {
      console.error("Error generating circulation report:", error);
      res.status(500).json({ error: "Failed to generate report" });
    }
  });

  // ===== Acquisitions Report =====
  app.get("/api/reports/acquisitions", async (req, res) => {
    try {
      const staff = await requireStaff(req, res); if (!staff) return;

      let fromDate: Date | undefined;
      if (req.query.from) {
        fromDate = new Date(String(req.query.from));
        if (isNaN(fromDate.getTime())) return res.status(400).json({ error: "Invalid 'from' date" });
      }
      let toDate: Date | undefined;
      if (req.query.to) {
        const raw = String(req.query.to);
        toDate = new Date(raw);
        if (isNaN(toDate.getTime())) return res.status(400).json({ error: "Invalid 'to' date" });
        if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) toDate.setHours(23, 59, 59, 999);
      }
      let libraryIdFilter: number | undefined;
      if (req.query.libraryId) {
        libraryIdFilter = parseInt(String(req.query.libraryId));
        if (isNaN(libraryIdFilter)) return res.status(400).json({ error: "Invalid libraryId" });
      }
      const sourceFilter = req.query.source ? String(req.query.source).toLowerCase() : undefined;
      const categoryFilter = req.query.category ? String(req.query.category).toLowerCase() : undefined;
      const statusFilter = req.query.status ? String(req.query.status).toUpperCase() : undefined;
      const conditionFilter = req.query.condition ? String(req.query.condition).toUpperCase() : undefined;
      const formatFilter = req.query.format ? String(req.query.format).toUpperCase() : undefined;
      const qFilter = req.query.q ? String(req.query.q).toLowerCase() : undefined;

      const [allCopies, allBooks, allLibraries] = await Promise.all([
        storage.getAllBookCopies(),
        storage.getAllBooks(),
        storage.getAllLibraries(),
      ]);
      const showInternalSsn = (await storage.getSystemConfig("acquisitions_show_internal_ssn"))?.value === "true";
      const bookMap = new Map(allBooks.map(b => [b.id, b]));
      const libMap = new Map(allLibraries.map(l => [l.id, l]));

      const filtered = allCopies.filter(c => {
        const d = c.acquisitionDate ? new Date(c.acquisitionDate) : null;
        if (fromDate) { if (!d || d < fromDate) return false; }
        if (toDate) { if (!d || d > toDate) return false; }
        if (libraryIdFilter !== undefined && c.libraryId !== libraryIdFilter) return false;
        if (sourceFilter && (c.acquisitionSource || '').toLowerCase() !== sourceFilter) return false;
        if (statusFilter && c.status !== statusFilter) return false;
        if (conditionFilter && (c.condition || '').toUpperCase() !== conditionFilter) return false;
        const book = bookMap.get(c.bookId);
        if (categoryFilter && (book?.category || '').toLowerCase() !== categoryFilter) return false;
        if (formatFilter && (book?.format || '').toUpperCase() !== formatFilter) return false;
        if (qFilter) {
          const haystack = `${book?.title || ''} ${book?.author || ''} ${book?.isbn || ''} ${c.barcode}`.toLowerCase();
          if (!haystack.includes(qFilter)) return false;
        }
        return true;
      });

      const enriched = filtered.map(c => {
        const book = bookMap.get(c.bookId);
        const lib = c.libraryId ? libMap.get(c.libraryId) : null;
        // Price: prefer copy-level price, fall back to book unit price
        const price = (c.price != null && c.price > 0) ? c.price : (book?.unitPrice ?? 0);
        return {
          id: c.id,
          barcode: c.barcode,
          bookId: c.bookId,
          bookTitle: book?.title || '—',
          bookIsbn: book?.isbn || '',
          author: book?.author || '',
          category: book?.category || '',
          format: book?.format || '',
          libraryId: c.libraryId,
          libraryName: lib?.name || 'Unallocated',
          acquisitionDate: c.acquisitionDate,
          acquisitionSource: c.acquisitionSource || '',
          price,
          priceSource: (c.price != null && c.price > 0) ? 'copy' : 'book',
          status: c.status,
          condition: c.condition || '',
          ...(showInternalSsn ? { internalSSN: c.userDefinedSSN || c.internalSSN || '' } : {}),
        };
      });

      const totalCopies = enriched.length;
      const totalSpend = enriched.reduce((s, e) => s + (e.price || 0), 0);
      const pricedCount = enriched.filter(e => (e.price || 0) > 0).length;
      const avgUnitPrice = pricedCount > 0 ? Math.round(totalSpend / pricedCount) : 0;
      const uniqueTitles = new Set(enriched.map(e => e.bookId)).size;

      const groupSum = <K extends string | number>(keyFn: (e: typeof enriched[number]) => K, labelFn: (e: typeof enriched[number]) => string) => {
        const m = new Map<K, { key: K; label: string; copies: number; spend: number; titles: Set<number> }>();
        for (const e of enriched) {
          const k = keyFn(e);
          if (!m.has(k)) m.set(k, { key: k, label: labelFn(e), copies: 0, spend: 0, titles: new Set() });
          const row = m.get(k)!;
          row.copies += 1;
          row.spend += (e.price || 0);
          row.titles.add(e.bookId);
        }
        return Array.from(m.values()).map(r => ({ key: r.key, label: r.label, copies: r.copies, spend: r.spend, titles: r.titles.size }));
      };

      const bySource = groupSum(e => (e.acquisitionSource || 'Unknown'), e => (e.acquisitionSource || 'Unknown'))
        .sort((a, b) => b.spend - a.spend);
      const byLibrary = groupSum(e => (e.libraryId ?? 0), e => e.libraryName)
        .sort((a, b) => b.spend - a.spend);
      const byCategory = groupSum(e => (e.category || 'Uncategorized'), e => (e.category || 'Uncategorized'))
        .sort((a, b) => b.spend - a.spend);
      const byFormat = groupSum(e => (e.format || 'Unknown'), e => (e.format || 'Unknown'))
        .sort((a, b) => b.copies - a.copies);
      const byStatus = groupSum(e => e.status, e => e.status)
        .sort((a, b) => b.copies - a.copies);
      const byCondition = groupSum(e => (e.condition || 'Unknown'), e => (e.condition || 'Unknown'))
        .sort((a, b) => b.copies - a.copies);

      // Monthly time series
      const seriesMap = new Map<string, { month: string; copies: number; spend: number }>();
      for (const e of enriched) {
        if (!e.acquisitionDate) continue;
        const d = new Date(e.acquisitionDate);
        const month = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
        if (!seriesMap.has(month)) seriesMap.set(month, { month, copies: 0, spend: 0 });
        const row = seriesMap.get(month)!;
        row.copies += 1;
        row.spend += (e.price || 0);
      }
      const timeSeries = Array.from(seriesMap.values()).sort((a, b) => a.month.localeCompare(b.month));

      // Distinct filter option values (from unfiltered set for full dropdown population)
      const allSources = Array.from(new Set(allCopies.map(c => c.acquisitionSource).filter(Boolean) as string[])).sort();
      const allCategories = Array.from(new Set(allBooks.map(b => b.category).filter(Boolean) as string[])).sort();
      const allStatuses = Array.from(new Set(allCopies.map(c => c.status).filter(Boolean) as string[])).sort();
      const allConditions = Array.from(new Set(allCopies.map(c => c.condition).filter(Boolean) as string[])).sort();
      const allFormats = Array.from(new Set(allBooks.map(b => b.format).filter(Boolean) as string[])).sort();

      res.json({
        totals: {
          totalCopies,
          totalSpend,
          avgUnitPrice,
          uniqueTitles,
          pricedCopies: pricedCount,
          datedCopies: enriched.filter(e => !!e.acquisitionDate).length,
        },
        bySource,
        byLibrary,
        byCategory,
        byFormat,
        byStatus,
        byCondition,
        timeSeries,
        showInternalSsn,
        copies: enriched,
        filters: { sources: allSources, categories: allCategories, statuses: allStatuses, conditions: allConditions, formats: allFormats },
      });
    } catch (error) {
      console.error("Error generating acquisitions report:", error);
      res.status(500).json({ error: "Failed to generate report" });
    }
  });

  // ===== Inventory API =====
  app.get("/api/inventory", async (req, res) => {
    try {
      const currentUser = await requireStaff(req, res);
      if (!currentUser) return;
      const { sessionId } = req.query;
      
      if (sessionId && typeof sessionId === 'string') {
        const inventory = await storage.getInventoryBySession(sessionId);
        return res.json(inventory);
      }
      
      res.status(400).json({ error: "sessionId query parameter is required" });
    } catch (error) {
      console.error("Error fetching inventory:", error);
      res.status(500).json({ error: "Failed to fetch inventory records" });
    }
  });

  app.post("/api/inventory", async (req, res) => {
    try {
      const currentUser = await requireLocalAdmin(req, res);
      if (!currentUser) return;
      const validated = insertInventorySchema.parse(req.body);
      const inventory = await storage.createInventory(validated);
      res.status(201).json(inventory);
    } catch (error) {
      if (error instanceof z.ZodError) {
        return res.status(400).json({ error: fromZodError(error).toString() });
      }
      console.error("Error creating inventory record:", error);
      res.status(500).json({ error: "Failed to create inventory record" });
    }
  });

  app.patch("/api/inventory/:id", async (req, res) => {
    try {
      const currentUser = await requireLocalAdmin(req, res);
      if (!currentUser) return;
      const id = parseInt(req.params.id);
      const validated = insertInventorySchema.partial().parse(req.body);
      
      const inventory = await storage.updateInventory(id, validated);
      
      if (!inventory) {
        return res.status(404).json({ error: "Inventory record not found" });
      }
      
      res.json(inventory);
    } catch (error) {
      if (error instanceof z.ZodError) {
        return res.status(400).json({ error: fromZodError(error).toString() });
      }
      console.error("Error updating inventory:", error);
      res.status(500).json({ error: "Failed to update inventory record" });
    }
  });

  // ===== Audit Sessions API =====
  app.get("/api/audit-sessions", async (req, res) => {
    try {
      const currentUser = await requireStaff(req, res);
      if (!currentUser) return;
      const { libraryId, active } = req.query;
      
      if (active === 'true') {
        const sessions = await storage.getActiveAuditSessions();
        return res.json(sessions);
      }
      
      if (libraryId && typeof libraryId === 'string') {
        const sessions = await storage.getAuditSessionsByLibrary(parseInt(libraryId));
        return res.json(sessions);
      }
      
      const sessions = await storage.getAllAuditSessions();
      res.json(sessions);
    } catch (error) {
      console.error("Error fetching audit sessions:", error);
      res.status(500).json({ error: "Failed to fetch audit sessions" });
    }
  });

  app.get("/api/audit-sessions/:id", async (req, res) => {
    try {
      const currentUser = await requireStaff(req, res);
      if (!currentUser) return;
      const id = parseInt(req.params.id);
      const session = await storage.getAuditSession(id);
      
      if (!session) {
        return res.status(404).json({ error: "Audit session not found" });
      }
      
      res.json(session);
    } catch (error) {
      console.error("Error fetching audit session:", error);
      res.status(500).json({ error: "Failed to fetch audit session" });
    }
  });

  app.get("/api/audit-sessions/:id/stats", async (req, res) => {
    try {
      const currentUser = await requireStaff(req, res);
      if (!currentUser) return;
      const id = parseInt(req.params.id);
      const session = await storage.getAuditSession(id);
      
      if (!session) {
        return res.status(404).json({ error: "Audit session not found" });
      }
      
      const stats = await storage.getInventorySessionStats(id);
      res.json(stats);
    } catch (error) {
      console.error("Error fetching audit session stats:", error);
      res.status(500).json({ error: "Failed to fetch audit session stats" });
    }
  });

  app.post("/api/audit-sessions", async (req, res) => {
    try {
      const currentUser = await requireLocalAdmin(req, res);
      if (!currentUser) return;
      const validated = insertAuditSessionSchema.parse(req.body);
      const session = await storage.createAuditSession({
        ...validated,
        totalScanned: 0,
        totalMissing: 0,
        discrepancies: 0,
      });
      
      // Pre-populate inventory items as PENDING for all available book copies
      let copies;
      if (session.libraryId) {
        copies = await storage.getBookCopiesByLibrary(session.libraryId);
      } else {
        // If no library specified, include all copies from all libraries
        copies = await storage.getAllBookCopies();
      }
      
      // Only include copies that are AVAILABLE (not checked out, lost, etc.)
      const availableCopies = copies.filter(c => c.status === 'AVAILABLE');
      
      for (const copy of availableCopies) {
        await storage.createInventoryItem({
          auditSessionId: session.id,
          bookCopyId: copy.id,
          status: 'PENDING',
          expectedLocation: copy.shelfLocation || null,
          scannedLocation: null,
          condition: null,
          scannedAt: null,
          notes: null,
        });
      }
      
      logAudit(req, { category: 'INVENTORY', action: 'AUDIT_SESSION_CREATED', targetType: 'audit_session', targetId: String(session.id), details: { sessionCode: session.sessionCode, libraryId: session.libraryId } });
      res.status(201).json(session);
    } catch (error) {
      if (error instanceof z.ZodError) {
        return res.status(400).json({ error: fromZodError(error).toString() });
      }
      console.error("Error creating audit session:", error);
      res.status(500).json({ error: "Failed to create audit session" });
    }
  });

  app.patch("/api/audit-sessions/:id", async (req, res) => {
    try {
      const currentUser = await requireLocalAdmin(req, res);
      if (!currentUser) return;
      const id = parseInt(req.params.id);
      const validated = insertAuditSessionSchema.partial().parse(req.body);
      
      const session = await storage.updateAuditSession(id, validated);
      
      if (!session) {
        return res.status(404).json({ error: "Audit session not found" });
      }
      
      res.json(session);
    } catch (error) {
      if (error instanceof z.ZodError) {
        return res.status(400).json({ error: fromZodError(error).toString() });
      }
      console.error("Error updating audit session:", error);
      res.status(500).json({ error: "Failed to update audit session" });
    }
  });

  app.post("/api/audit-sessions/:id/complete", async (req, res) => {
    try {
      const currentUser = await requireLocalAdmin(req, res);
      if (!currentUser) return;
      const id = parseInt(req.params.id);
      const session = await storage.getAuditSession(id);
      
      if (!session) {
        return res.status(404).json({ error: "Audit session not found" });
      }
      
      if (session.status !== 'ACTIVE') {
        return res.status(400).json({ error: "Session is not active" });
      }
      
      const stats = await storage.getInventorySessionStats(id);
      
      const updated = await storage.updateAuditSession(id, {
        status: 'COMPLETED',
        completedAt: new Date(),
        totalScanned: stats.verified,
        totalMissing: stats.missing,
        discrepancies: stats.discrepancy
      });
      
      logAudit(req, { category: 'INVENTORY', action: 'AUDIT_SESSION_COMPLETED', targetType: 'audit_session', targetId: String(id), details: { verified: stats.verified, missing: stats.missing, discrepancies: stats.discrepancy } });
      res.json(updated);
    } catch (error) {
      console.error("Error completing audit session:", error);
      res.status(500).json({ error: "Failed to complete audit session" });
    }
  });

  // Get enriched inventory items for a session
  app.get("/api/audit-sessions/:id/items-enriched", async (req, res) => {
    try {
      const currentUser = await requireStaff(req, res);
      if (!currentUser) return;
      const id = parseInt(req.params.id);
      const session = await storage.getAuditSession(id);
      
      if (!session) {
        return res.status(404).json({ error: "Audit session not found" });
      }
      
      const items = await storage.getInventoryItemsBySession(id);
      
      // Enrich items with book, copy, and library details
      const enrichedItems = await Promise.all(items.map(async (item) => {
        const copy = await storage.getBookCopy(item.bookCopyId);
        const book = copy ? await storage.getBook(copy.bookId) : null;
        const library = copy?.libraryId ? await storage.getLibrary(copy.libraryId) : null;
        return {
          ...item,
          book: book ? { title: book.title, author: book.author, isbn: book.isbn } : null,
          copy: copy ? { 
            internalSSN: copy.internalSSN, 
            userDefinedSSN: copy.userDefinedSSN,
            shelfLocation: copy.shelfLocation,
            condition: copy.condition
          } : null,
          library: library ? { id: library.id, name: library.name, code: library.code } : null,
        };
      }));
      
      res.json(enrichedItems);
    } catch (error) {
      console.error("Error fetching enriched inventory items:", error);
      res.status(500).json({ error: "Failed to fetch inventory items" });
    }
  });

  // Download audit report as Excel
  app.get("/api/audit-sessions/:id/report", async (req, res) => {
    try {
      const currentUser = await requireStaff(req, res);
      if (!currentUser) return;
      const id = parseInt(req.params.id);
      const session = await storage.getAuditSession(id);
      
      if (!session) {
        return res.status(404).json({ error: "Audit session not found" });
      }
      
      const items = await storage.getInventoryItemsBySession(id);
      
      // Enrich items with book and copy details
      const enrichedItems = await Promise.all(items.map(async (item) => {
        const copy = await storage.getBookCopy(item.bookCopyId);
        const book = copy ? await storage.getBook(copy.bookId) : null;
        const library = copy?.libraryId ? await storage.getLibrary(copy.libraryId) : null;
        return { item, copy, book, library };
      }));
      
      // Separate into verified, pending, and missing
      const verifiedItems = enrichedItems.filter(e => 
        e.item.status === 'VERIFIED' || e.item.status === 'FOUND' || e.item.status === 'DISCREPANCY'
      );
      const pendingItems = enrichedItems.filter(e => e.item.status === 'PENDING');
      const missingItems = enrichedItems.filter(e => e.item.status === 'MISSING');
      
      // Create workbook with multiple sheets
      const workbook = XLSX.utils.book_new();
      
      // Summary sheet
      const stats = await storage.getInventorySessionStats(id);
      const summaryData = [
        ['Audit Session Report'],
        ['Session Code', session.sessionCode],
        ['Status', session.status],
        ['Started', session.startedAt ? new Date(session.startedAt).toLocaleString() : '-'],
        ['Completed', session.completedAt ? new Date(session.completedAt).toLocaleString() : '-'],
        [],
        ['Summary'],
        ['Total Items', stats.total],
        ['Verified', stats.verified],
        ['Pending', stats.pending],
        ['Missing', stats.missing],
        ['Discrepancies', stats.discrepancy],
      ];
      const summarySheet = XLSX.utils.aoa_to_sheet(summaryData);
      XLSX.utils.book_append_sheet(workbook, summarySheet, 'Summary');
      
      // Verified items sheet
      const verifiedData = [
        ['Book Title', 'Author', 'ISBN', 'SSN', 'User Defined SSN', 'Library', 'Expected Location', 'Scanned Location', 'Condition', 'Status', 'Scanned At', 'Notes']
      ];
      verifiedItems.forEach(({ item, copy, book, library }) => {
        verifiedData.push([
          book?.title || '-',
          book?.author || '-',
          book?.isbn || '-',
          copy?.internalSSN || '-',
          copy?.userDefinedSSN || '-',
          library?.name || '-',
          item.expectedLocation || copy?.shelfLocation || '-',
          item.scannedLocation || '-',
          item.condition || copy?.condition || '-',
          item.status,
          item.scannedAt ? new Date(item.scannedAt).toLocaleString() : '-',
          item.notes || '-',
        ]);
      });
      const verifiedSheet = XLSX.utils.aoa_to_sheet(verifiedData);
      XLSX.utils.book_append_sheet(workbook, verifiedSheet, 'Verified');
      
      // Pending items sheet (not verified yet - potentially missing)
      const pendingData = [
        ['Book Title', 'Author', 'ISBN', 'SSN', 'User Defined SSN', 'Library', 'Expected Location', 'Condition', 'Status']
      ];
      pendingItems.forEach(({ item, copy, book, library }) => {
        pendingData.push([
          book?.title || '-',
          book?.author || '-',
          book?.isbn || '-',
          copy?.internalSSN || '-',
          copy?.userDefinedSSN || '-',
          library?.name || '-',
          item.expectedLocation || copy?.shelfLocation || '-',
          copy?.condition || '-',
          item.status,
        ]);
      });
      const pendingSheet = XLSX.utils.aoa_to_sheet(pendingData);
      XLSX.utils.book_append_sheet(workbook, pendingSheet, 'Pending (Not Verified)');
      
      // Missing items sheet (always included)
      const missingData = [
        ['Book Title', 'Author', 'ISBN', 'SSN', 'User Defined SSN', 'Library', 'Expected Location', 'Condition', 'Status', 'Notes']
      ];
      missingItems.forEach(({ item, copy, book, library }) => {
        missingData.push([
          book?.title || '-',
          book?.author || '-',
          book?.isbn || '-',
          copy?.internalSSN || '-',
          copy?.userDefinedSSN || '-',
          library?.name || '-',
          item.expectedLocation || copy?.shelfLocation || '-',
          copy?.condition || '-',
          item.status,
          item.notes || '-',
        ]);
      });
      const missingSheet = XLSX.utils.aoa_to_sheet(missingData);
      XLSX.utils.book_append_sheet(workbook, missingSheet, 'Missing');
      
      const buffer = XLSX.write(workbook, { type: "buffer", bookType: "xlsx" });
      res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
      res.setHeader("Content-Disposition", `attachment; filename=audit_report_${session.sessionCode}.xlsx`);
      res.send(buffer);
    } catch (error) {
      console.error("Error generating audit report:", error);
      res.status(500).json({ error: "Failed to generate audit report" });
    }
  });

  // ===== Inventory Items API =====
  app.get("/api/inventory-items", async (req, res) => {
    try {
      const currentUser = await requireStaff(req, res);
      if (!currentUser) return;
      const { sessionId } = req.query;
      
      if (!sessionId || typeof sessionId !== 'string') {
        return res.status(400).json({ error: "sessionId query parameter is required" });
      }
      
      const items = await storage.getInventoryItemsBySession(parseInt(sessionId));
      
      // Enrich items with book and copy details
      const enrichedItems = await Promise.all(items.map(async (item) => {
        const copy = await storage.getBookCopy(item.bookCopyId);
        const book = copy ? await storage.getBook(copy.bookId) : null;
        return {
          ...item,
          copy,
          book,
        };
      }));
      
      res.json(enrichedItems);
    } catch (error) {
      console.error("Error fetching inventory items:", error);
      res.status(500).json({ error: "Failed to fetch inventory items" });
    }
  });

  app.post("/api/inventory-items", async (req, res) => {
    try {
      const currentUser = await requireLocalAdmin(req, res);
      if (!currentUser) return;
      const validated = insertInventoryItemSchema.parse(req.body);
      
      // Check if item already exists for this session and copy
      const existing = await storage.getInventoryItemBySessionAndCopy(
        validated.auditSessionId,
        validated.bookCopyId
      );
      
      if (existing) {
        // Update existing item
        const updated = await storage.updateInventoryItem(existing.id, validated);
        return res.json(updated);
      }
      
      const item = await storage.createInventoryItem(validated);
      res.status(201).json(item);
    } catch (error) {
      if (error instanceof z.ZodError) {
        return res.status(400).json({ error: fromZodError(error).toString() });
      }
      console.error("Error creating inventory item:", error);
      res.status(500).json({ error: "Failed to create inventory item" });
    }
  });

  app.patch("/api/inventory-items/:id", async (req, res) => {
    try {
      const currentUser = await requireLocalAdmin(req, res);
      if (!currentUser) return;
      const id = parseInt(req.params.id);
      const validated = insertInventoryItemSchema.partial().parse(req.body);
      
      const item = await storage.updateInventoryItem(id, validated);
      
      if (!item) {
        return res.status(404).json({ error: "Inventory item not found" });
      }
      
      res.json(item);
    } catch (error) {
      if (error instanceof z.ZodError) {
        return res.status(400).json({ error: fromZodError(error).toString() });
      }
      console.error("Error updating inventory item:", error);
      res.status(500).json({ error: "Failed to update inventory item" });
    }
  });

  // Scan SSN endpoint - verifies a copy during inventory audit
  app.post("/api/audit-sessions/:sessionId/scan", async (req, res) => {
    try {
      const currentUser = await requireLocalAdmin(req, res);
      if (!currentUser) return;
      const sessionId = parseInt(req.params.sessionId);
      const { ssn, shelfLocation, condition, notes } = req.body;
      
      if (!ssn) {
        return res.status(400).json({ error: "SSN is required" });
      }
      
      // Verify session exists and is active
      const session = await storage.getAuditSession(sessionId);
      if (!session) {
        return res.status(404).json({ error: "Audit session not found" });
      }
      if (session.status !== 'ACTIVE') {
        return res.status(400).json({ error: "Audit session is not active" });
      }
      
      // Find copy by SSN
      const copies = await storage.getAllBookCopies();
      const copy = copies.find(c => c.internalSSN === ssn || c.userDefinedSSN === ssn);
      
      if (!copy) {
        // SSN not found in system
        return res.status(404).json({ 
          error: "Copy not found",
          ssn,
          message: "No book copy found with this SSN"
        });
      }
      
      // Get book details for the response
      const book = await storage.getBook(copy.bookId);
      
      // Check if copy belongs to this library
      if (session.libraryId && copy.libraryId !== session.libraryId) {
        // Check if there's already an item for this copy (shouldn't be, but check)
        const existingItem = await storage.getInventoryItemBySessionAndCopy(sessionId, copy.id);
        let item;
        if (existingItem) {
          item = await storage.updateInventoryItem(existingItem.id, {
            status: 'DISCREPANCY',
            scannedLocation: shelfLocation || null,
            condition: condition || copy.condition || null,
            scannedAt: new Date(),
            notes: notes || `Copy belongs to different library (Library ID: ${copy.libraryId})`
          });
        } else {
          item = await storage.createInventoryItem({
            auditSessionId: sessionId,
            bookCopyId: copy.id,
            status: 'DISCREPANCY',
            scannedLocation: shelfLocation || null,
            expectedLocation: copy.shelfLocation || null,
            condition: condition || copy.condition || null,
            scannedAt: new Date(),
            notes: notes || `Copy belongs to different library (Library ID: ${copy.libraryId})`
          });
        }
        
        return res.json({
          item,
          copy,
          book,
          warning: "Copy belongs to a different library"
        });
      }
      
      // Check if there's a pending item for this copy (should exist from session creation)
      const existing = await storage.getInventoryItemBySessionAndCopy(sessionId, copy.id);
      
      if (existing && existing.status !== 'PENDING') {
        // Already scanned
        return res.json({
          item: existing,
          copy,
          book,
          duplicate: true,
          message: "This copy was already scanned in this session"
        });
      }
      
      // Determine status based on location match
      const scannedLoc = shelfLocation || null;
      const locationMatch = !scannedLoc || scannedLoc === copy.shelfLocation;
      const status = locationMatch ? 'VERIFIED' : 'DISCREPANCY';
      
      let item;
      if (existing) {
        // Update existing pending item to verified
        item = await storage.updateInventoryItem(existing.id, {
          status,
          scannedLocation: scannedLoc,
          condition: condition || copy.condition || null,
          scannedAt: new Date(),
          notes: notes || (locationMatch ? null : `Location mismatch: expected ${copy.shelfLocation}, found at ${scannedLoc}`)
        });
      } else {
        // Create new item (for copies not in the original scope)
        item = await storage.createInventoryItem({
          auditSessionId: sessionId,
          bookCopyId: copy.id,
          status,
          scannedLocation: scannedLoc,
          expectedLocation: copy.shelfLocation || null,
          condition: condition || copy.condition || null,
          scannedAt: new Date(),
          notes: notes || (locationMatch ? null : `Location mismatch: expected ${copy.shelfLocation}, found at ${scannedLoc}`)
        });
      }

      if (!item) {
        return res.status(500).json({ error: "Failed to save scanned inventory item" });
      }
      
      logAudit(req, { category: 'INVENTORY', action: 'ITEM_SCANNED', targetType: 'inventory_item', targetId: String(item.id), details: { sessionId, ssn, bookTitle: book?.title, status: item.status } });
      res.json({ item, copy, book });
    } catch (error) {
      console.error("Error scanning item:", error);
      res.status(500).json({ error: "Failed to scan item" });
    }
  });

  // ===== System Config API =====
  app.get("/api/config", async (req, res) => {
    try {
      const currentUser = await requireLocalAdmin(req, res);
      if (!currentUser) return;
      const configs = await storage.getAllSystemConfig();
      res.json(configs.map((config) => ({
        ...config,
        value: /pass|token|secret|private.?key|client.?secret/i.test(config.key)
          ? "••••••••"
          : config.value,
      })));
    } catch (error) {
      console.error("Error fetching config:", error);
      res.status(500).json({ error: "Failed to fetch configuration" });
    }
  });

  app.post("/api/config", async (req, res) => {
    try {
      const currentUser = await requireLocalAdmin(req, res);
      if (!currentUser) return;
      const validated = insertSystemConfigSchema.parse(req.body);
      if (validated.key === "accession_number_scope") {
        if (!["OFF", "ORGANIZATION", "LIBRARY"].includes(validated.value)) {
          return res.status(400).json({ error: "Accession numbering scope must be OFF, ORGANIZATION, or LIBRARY" });
        }
        if (validated.value === "ORGANIZATION" && await storage.hasAccessionNumberCollisions()) {
          return res.status(409).json({
            error: "Organization-wide numbering cannot be enabled while duplicate accession numbers exist. Resolve the duplicates first.",
          });
        }
        if (validated.value !== "OFF") {
          await storage.assignMissingAccessionNumbers(validated.value as "ORGANIZATION" | "LIBRARY");
        }
      }
      const config = await storage.setSystemConfig(validated);
      if (validated.key === CIRCULATION_POLICY_KEY) invalidateCirculationPolicyCache();
      const isSensitive = /pass|token|secret|private.?key|client.?secret/i.test(validated.key);
      logAudit(req, { category: 'SYSTEM_CONFIG', action: 'CONFIG_UPDATED', userId: currentUser.id, userName: currentUser.name, targetType: 'config', targetId: validated.key, details: { key: validated.key, value: isSensitive ? "[REDACTED]" : validated.value } });
      res.json(isSensitive ? { ...config, value: "••••••••" } : config);
    } catch (error) {
      if (error instanceof z.ZodError) {
        return res.status(400).json({ error: fromZodError(error).toString() });
      }
      console.error("Error setting config:", error);
      res.status(500).json({ error: "Failed to set configuration" });
    }
  });

  // ===== Circulation Policy (global defaults) =====
  app.get("/api/circulation-policy", async (req, res) => {
    try {
      const staff = await requireStaff(req, res); if (!staff) return;
      const defaults = await loadGlobalCirculationDefaults();
      res.json(defaults);
    } catch (error) {
      console.error("Error fetching circulation policy:", error);
      res.status(500).json({ error: "Failed to fetch circulation policy" });
    }
  });

  app.put("/api/circulation-policy", async (req, res) => {
    try {
      const currentUser = await requireLocalAdmin(req, res);
      if (!currentUser) return;
      const policyShape = z.object({
        finePerDay: z.number().min(0).optional().nullable(),
        gracePeriodDays: z.number().int().min(0).optional().nullable(),
        maxFineCap: z.number().min(0).optional().nullable(),
        loanPeriodDays: z.number().int().min(0).optional().nullable(),
        maxBooksPerUser: z.number().int().min(0).optional().nullable(),
        renewalLimit: z.number().int().min(0).optional().nullable(),
        reservationDays: z.number().int().min(0).optional().nullable(),
        allowRenewals: z.boolean().optional().nullable(),
        enableLateFines: z.boolean().optional().nullable(),
      });
      const bodySchema = z.object({
        policy: policyShape,
        reason: z.string().min(3, "A reason for the change is required (min 3 characters)").max(500),
        effectiveFrom: z.string().datetime().optional(),
      });
      const { policy, reason, effectiveFrom } = bodySchema.parse(req.body || {});
      const cleaned: Record<string, any> = {};
      Object.entries(policy).forEach(([k, v]) => { if (v !== null && v !== undefined) cleaned[k] = v; });
      const effDate = effectiveFrom ? new Date(effectiveFrom) : new Date();
      const isBackdated = effDate.getTime() < Date.now() - 60_000;

      await storage.createCirculationPolicyVersion({
        scope: 'GLOBAL',
        libraryId: null,
        policy: cleaned as any,
        effectiveFrom: effDate,
        reason,
        createdBy: currentUser.id,
        createdByName: currentUser.name,
      });
      await storage.setSystemConfig({
        key: CIRCULATION_POLICY_KEY,
        value: JSON.stringify(cleaned),
        category: "circulation",
        description: "Global default circulation policy (per-library overrides take precedence)",
      });
      invalidateCirculationPolicyCache();
      logAudit(req, { category: 'FINES', action: 'CIRCULATION_POLICY_VERSION_CREATED', userId: currentUser.id, userName: currentUser.name, targetType: 'policy_version', targetId: 'GLOBAL', details: { policy: cleaned, reason, effectiveFrom: effDate.toISOString(), backdated: isBackdated } });
      res.json({ ...cleaned, _meta: { effectiveFrom: effDate.toISOString(), reason, backdated: isBackdated } });
    } catch (error) {
      if (error instanceof z.ZodError) {
        return res.status(400).json({ error: fromZodError(error).toString() });
      }
      console.error("Error saving circulation policy:", error);
      res.status(500).json({ error: "Failed to save circulation policy" });
    }
  });

  // List circulation policy version history (global or per-library)
  app.get("/api/circulation-policy/history", async (req, res) => {
    try {
      const staff = await requireStaff(req, res); if (!staff) return;
      const scopeParam = (req.query.scope as string | undefined)?.toUpperCase();
      const scope = scopeParam === 'LIBRARY' ? 'LIBRARY' : 'GLOBAL';
      const libraryIdRaw = req.query.libraryId as string | undefined;
      let libraryId: number | null | undefined = undefined;
      if (scope === 'LIBRARY') {
        if (!libraryIdRaw) return res.status(400).json({ error: "libraryId is required when scope=LIBRARY" });
        libraryId = parseInt(libraryIdRaw, 10);
        if (isNaN(libraryId)) return res.status(400).json({ error: "libraryId must be a number" });
      }
      const limit = Math.min(parseInt((req.query.limit as string) || '100', 10), 500);
      const rows = await storage.getCirculationPolicyVersions({ scope, libraryId, limit });
      res.json(rows);
    } catch (error) {
      console.error("Error fetching policy history:", error);
      res.status(500).json({ error: "Failed to fetch policy history" });
    }
  });

  // Get / set the fine calculation mode (LOCK_TO_DUE_DATE | SEGMENT_PER_DAY)
  app.get("/api/fine-calculation-mode", async (req, res) => {
    try {
      const staff = await requireStaff(req, res); if (!staff) return;
      const mode = await loadFineCalculationMode();
      res.json({ mode });
    } catch (error) {
      console.error("Error fetching fine calculation mode:", error);
      res.status(500).json({ error: "Failed to fetch fine calculation mode" });
    }
  });

  app.put("/api/fine-calculation-mode", async (req, res) => {
    try {
      const currentUser = await requireLocalAdmin(req, res);
      if (!currentUser) return;
      const schema = z.object({ mode: z.enum(['LOCK_TO_DUE_DATE', 'SEGMENT_PER_DAY']) });
      const { mode } = schema.parse(req.body || {});
      await storage.setSystemConfig({
        key: FINE_CALCULATION_MODE_KEY,
        value: mode,
        category: "circulation",
        description: "How accrued fines are calculated when policy changes mid-overdue (LOCK_TO_DUE_DATE | SEGMENT_PER_DAY)",
      });
      invalidateCirculationPolicyCache();
      logAudit(req, { category: 'FINES', action: 'FINE_CALCULATION_MODE_CHANGED', userId: currentUser.id, userName: currentUser.name, targetType: 'config', targetId: FINE_CALCULATION_MODE_KEY, details: { mode } });
      res.json({ mode });
    } catch (error) {
      if (error instanceof z.ZodError) {
        return res.status(400).json({ error: fromZodError(error).toString() });
      }
      console.error("Error saving fine calculation mode:", error);
      res.status(500).json({ error: "Failed to save fine calculation mode" });
    }
  });

  // ===== Resource Types API =====
  app.get("/api/resource-types", async (req, res) => {
    try {
      const { active } = req.query;
      
      if (active === 'true') {
        const types = await storage.getActiveResourceTypes();
        return res.json(types);
      }
      
      const types = await storage.getAllResourceTypes();
      res.json(types);
    } catch (error) {
      console.error("Error fetching resource types:", error);
      res.status(500).json({ error: "Failed to fetch resource types" });
    }
  });

  app.get("/api/resource-types/:id", async (req, res) => {
    try {
      const id = parseInt(req.params.id);
      const type = await storage.getResourceType(id);
      
      if (!type) {
        return res.status(404).json({ error: "Resource type not found" });
      }
      
      res.json(type);
    } catch (error) {
      console.error("Error fetching resource type:", error);
      res.status(500).json({ error: "Failed to fetch resource type" });
    }
  });

  app.post("/api/resource-types", async (req, res) => {
    try {
      const currentUser = await requireLocalAdmin(req, res);
      if (!currentUser) return;
      const validated = insertResourceTypeSchema.parse(req.body);
      const type = await storage.createResourceType(validated);
      logAudit(req, { category: 'CATALOG', action: 'RESOURCE_TYPE_CREATED', targetType: 'resource_type', targetId: String(type.id), details: { name: validated.name } });
      res.status(201).json(type);
    } catch (error) {
      if (error instanceof z.ZodError) {
        return res.status(400).json({ error: fromZodError(error).toString() });
      }
      console.error("Error creating resource type:", error);
      res.status(500).json({ error: "Failed to create resource type" });
    }
  });

  app.patch("/api/resource-types/:id", async (req, res) => {
    try {
      const currentUser = await requireLocalAdmin(req, res);
      if (!currentUser) return;
      const id = parseInt(req.params.id);
      const validated = insertResourceTypeSchema.partial().parse(req.body);
      
      const type = await storage.updateResourceType(id, validated);
      
      if (!type) {
        return res.status(404).json({ error: "Resource type not found" });
      }
      
      logAudit(req, { category: 'CATALOG', action: 'RESOURCE_TYPE_UPDATED', targetType: 'resource_type', targetId: String(id), details: { changedFields: Object.keys(validated) } });
      res.json(type);
    } catch (error) {
      if (error instanceof z.ZodError) {
        return res.status(400).json({ error: fromZodError(error).toString() });
      }
      console.error("Error updating resource type:", error);
      res.status(500).json({ error: "Failed to update resource type" });
    }
  });

  app.delete("/api/resource-types/:id", async (req, res) => {
    try {
      const currentUser = await requireLocalAdmin(req, res);
      if (!currentUser) return;
      const id = parseInt(req.params.id);
      await storage.deleteResourceType(id);
      logAudit(req, { category: 'CATALOG', action: 'RESOURCE_TYPE_DELETED', targetType: 'resource_type', targetId: String(id) });
      res.status(204).send();
    } catch (error) {
      console.error("Error deleting resource type:", error);
      res.status(500).json({ error: "Failed to delete resource type" });
    }
  });

  // ===== Categories API =====
  app.get("/api/categories", async (req, res) => {
    try {
      const { active } = req.query;
      
      if (active === 'true') {
        const cats = await storage.getActiveCategories();
        return res.json(cats);
      }
      
      const cats = await storage.getAllCategories();
      res.json(cats);
    } catch (error) {
      console.error("Error fetching categories:", error);
      res.status(500).json({ error: "Failed to fetch categories" });
    }
  });

  app.get("/api/categories/:id", async (req, res) => {
    try {
      const id = parseInt(req.params.id);
      const category = await storage.getCategory(id);
      
      if (!category) {
        return res.status(404).json({ error: "Category not found" });
      }
      
      res.json(category);
    } catch (error) {
      console.error("Error fetching category:", error);
      res.status(500).json({ error: "Failed to fetch category" });
    }
  });

  app.post("/api/categories", async (req, res) => {
    try {
      const currentUser = await requireLocalAdmin(req, res);
      if (!currentUser) return;
      const validated = insertCategorySchema.parse(req.body);
      const category = await storage.createCategory(validated);
      logAudit(req, { category: 'CATALOG', action: 'CATEGORY_CREATED', targetType: 'category', targetId: String(category.id), details: { name: validated.name } });
      res.status(201).json(category);
    } catch (error) {
      if (error instanceof z.ZodError) {
        return res.status(400).json({ error: fromZodError(error).toString() });
      }
      console.error("Error creating category:", error);
      res.status(500).json({ error: "Failed to create category" });
    }
  });

  app.patch("/api/categories/:id", async (req, res) => {
    try {
      const currentUser = await requireLocalAdmin(req, res);
      if (!currentUser) return;
      const id = parseInt(req.params.id);
      const validated = insertCategorySchema.partial().parse(req.body);
      
      const category = await storage.updateCategory(id, validated);
      
      if (!category) {
        return res.status(404).json({ error: "Category not found" });
      }
      
      logAudit(req, { category: 'CATALOG', action: 'CATEGORY_UPDATED', targetType: 'category', targetId: String(id), details: { changedFields: Object.keys(validated) } });
      res.json(category);
    } catch (error) {
      if (error instanceof z.ZodError) {
        return res.status(400).json({ error: fromZodError(error).toString() });
      }
      console.error("Error updating category:", error);
      res.status(500).json({ error: "Failed to update category" });
    }
  });

  app.delete("/api/categories/:id", async (req, res) => {
    try {
      const currentUser = await requireLocalAdmin(req, res);
      if (!currentUser) return;
      const id = parseInt(req.params.id);
      await storage.deleteCategory(id);
      logAudit(req, { category: 'CATALOG', action: 'CATEGORY_DELETED', targetType: 'category', targetId: String(id) });
      res.status(204).send();
    } catch (error) {
      console.error("Error deleting category:", error);
      res.status(500).json({ error: "Failed to delete category" });
    }
  });

  // ===== Z39.50 / ISBN Search API =====
  app.post("/api/z3950/search", async (req, res) => {
    try {
      const staff = await requireStaff(req, res);
      if (!staff) return;

      const rateLimit = checkZ3950RateLimit(staff.id);
      if (!rateLimit.allowed) {
        res.setHeader("Retry-After", String(rateLimit.retryAfterSeconds));
        return res.status(429).json({ error: "Too many catalog searches. Please wait before trying again." });
      }

      const parsedBody = z3950SearchSchema.safeParse(req.body);
      if (!parsedBody.success) {
        return res.status(400).json({ error: fromZodError(parsedBody.error).message });
      }

      const { isbn, query, server } = parsedBody.data;
      const searchQuery = String(query ?? isbn ?? "").trim();

      const cleanIsbn = searchQuery.replace(/[-\s]/g, "");
      const isIsbnQuery = /^(?:\d{9}[\dX]|\d{13})$/i.test(cleanIsbn);
      const selectedSource =
        server === "open-library" || server === "google-books" || server === "abebooks"
          ? server
          : "auto";
      if (selectedSource === "abebooks" && !isIsbnQuery) {
        return res.status(400).json({ error: "AbeBooks search requires a valid ISBN-10 or ISBN-13." });
      }
      const results: any[] = [];
      let attemptedProviders = 0;
      let failedProviders = 0;

      // This endpoint uses live public catalog metadata sources. The server names
      // accepted by older Add Resource flows are treated as the automatic source.
      if (selectedSource !== "google-books" && selectedSource !== "abebooks") {
        attemptedProviders += 1;
        try {
          const openLibUrl = isIsbnQuery
            ? `https://openlibrary.org/api/books?bibkeys=ISBN:${cleanIsbn}&format=json&jscmd=data`
            : `https://openlibrary.org/search.json?q=${encodeURIComponent(searchQuery)}&limit=10`;
          const openLibResponse = await fetch(openLibUrl, { signal: AbortSignal.timeout(8_000) });

          if (openLibResponse.ok) {
            const openLibData = await openLibResponse.json();
            if (isIsbnQuery) {
              const book = openLibData[`ISBN:${cleanIsbn}`];
              if (book) {
                results.push({
                  id: `ol-${cleanIsbn}`,
                  title: book.title || "Unknown Title",
                  author: book.authors?.map((author: any) => author.name).join(", ") || "Unknown Author",
                  isbn: searchQuery,
                  publisher: book.publishers?.map((publisher: any) => publisher.name).join(", ") || "Unknown Publisher",
                  year: typeof book.publish_date === "string" ? book.publish_date.match(/\d{4}/)?.[0] || "" : "",
                  source: "Open Library",
                  category: book.subjects?.slice(0, 3).map((subject: any) => subject.name).join(", ") || "General",
                  cover: book.cover?.medium || book.cover?.small || null,
                  numberOfPages: book.number_of_pages || null,
                });
              }
            } else {
              for (const [index, book] of (openLibData.docs || []).slice(0, 10).entries()) {
                results.push({
                  id: `ol-${book.key || index}`,
                  title: book.title || "Unknown Title",
                  author: book.author_name?.join(", ") || "Unknown Author",
                  isbn: book.isbn?.[0] || "",
                  publisher: book.publisher?.[0] || "Unknown Publisher",
                  year: book.first_publish_year ? String(book.first_publish_year) : "",
                  source: "Open Library",
                  category: book.subject?.slice(0, 3).join(", ") || "General",
                  cover: book.cover_i ? `https://covers.openlibrary.org/b/id/${book.cover_i}-M.jpg` : null,
                  numberOfPages: book.number_of_pages_median || null,
                });
              }
            }
          } else {
            failedProviders += 1;
          }
        } catch (openLibError) {
          failedProviders += 1;
          console.error("Open Library API error:", openLibError);
        }
      }

      // Google Books is used as a fallback for automatic searches, or directly
      // when selected in Settings.
      if (selectedSource === "google-books" || (selectedSource === "auto" && results.length === 0)) {
        attemptedProviders += 1;
        let googleBooksSucceeded = false;
        try {
          const googleQuery = isIsbnQuery ? `isbn:${cleanIsbn}` : searchQuery;
          const googleResponse = await fetch(
            `https://www.googleapis.com/books/v1/volumes?q=${encodeURIComponent(googleQuery)}&maxResults=10`,
            { signal: AbortSignal.timeout(8_000) },
          );

          if (googleResponse.ok) {
            googleBooksSucceeded = true;
            const googleData = await googleResponse.json();
            for (const bookResult of (googleData.items || []).slice(0, 10)) {
              const book = bookResult.volumeInfo || {};
              const identifiers = book.industryIdentifiers || [];
              results.push({
                id: `gb-${bookResult.id}`,
                title: book.title || "Unknown Title",
                author: book.authors?.join(", ") || "Unknown Author",
                isbn: identifiers.find((identifier: any) => identifier.type === "ISBN_13")?.identifier
                  || identifiers[0]?.identifier
                  || (isIsbnQuery ? searchQuery : ""),
                publisher: book.publisher || "Unknown Publisher",
                year: typeof book.publishedDate === "string" ? book.publishedDate.substring(0, 4) : "",
                source: "Google Books",
                category: book.categories?.join(", ") || "General",
                cover: book.imageLinks?.thumbnail || null,
                numberOfPages: book.pageCount || null,
                description: book.description || null,
              });
            }
          } else if (isIsbnQuery) {
            const webRecord = await searchGoogleBooksWeb(cleanIsbn);
            if (webRecord) {
              googleBooksSucceeded = true;
              results.push(webRecord);
            }
          }
        } catch (googleError) {
          console.error("Google Books API error:", googleError);
          if (isIsbnQuery) {
            try {
              const webRecord = await searchGoogleBooksWeb(cleanIsbn);
              if (webRecord) {
                googleBooksSucceeded = true;
                results.push(webRecord);
              }
            } catch (webError) {
              console.error("Google Books web fallback error:", webError);
            }
          }
        }
        if (!googleBooksSucceeded) {
          failedProviders += 1;
        }
      }

      if (
        isIsbnQuery &&
        (selectedSource === "abebooks" || (selectedSource === "auto" && results.length === 0))
      ) {
        attemptedProviders += 1;
        try {
          const abeBooksRecord = await searchAbeBooksWeb(cleanIsbn);
          if (abeBooksRecord) {
            results.push(abeBooksRecord);
          } else {
            failedProviders += 1;
          }
        } catch (abeBooksError) {
          failedProviders += 1;
          console.error("AbeBooks web fallback error:", abeBooksError);
        }
      }

      if (attemptedProviders > 0 && failedProviders === attemptedProviders) {
        return res.status(502).json({ error: "Live catalog providers are temporarily unavailable. Please try again." });
      }

      res.json(results);
    } catch (error) {
      console.error("Error performing ISBN search:", error);
      res.status(500).json({ error: "Failed to perform ISBN search" });
    }
  });

  // ===== Bulk Upload API =====
  const upload = multer({ 
    storage: multer.memoryStorage(),
    limits: { fileSize: 2 * 1024 * 1024 }
  });

  app.get("/api/catalog/bulk-upload/template", async (req, res) => {
    try {
      const mode = req.query.mode as string || "search";
      const workbook = XLSX.utils.book_new();
      
      let headers: string[];
      let sampleData: any[];
      
      if (mode === "search") {
        headers = ["Resource Type", "ISBN", "Book Name (Optional)", "Copies", "Acquisition Date", "Acquisition Source"];
        sampleData = [
          ["Book", "978-0-13-468599-1", "The Pragmatic Programmer", 2, "2024-01-15", "Purchase"],
          ["Book", "978-0-596-51774-8", "JavaScript: The Good Parts", 1, "2024-01-15", "Donation"],
        ];
      } else {
        headers = ["Resource Type", "ISBN", "Title", "Author", "Publisher", "Published Year", "Category", "Format", "Copies", "Acquisition Date", "Acquisition Source", "Shelf Location", "Price"];
        sampleData = [
          ["Book", "978-0-13-468599-1", "The Pragmatic Programmer", "David Thomas, Andrew Hunt", "Addison-Wesley", 2019, "Computer Science", "PHYSICAL", 2, "2024-01-15", "Purchase", "CS-001-A", 4500],
          ["Book", "978-0-596-51774-8", "JavaScript: The Good Parts", "Douglas Crockford", "O'Reilly Media", 2008, "Programming", "PHYSICAL", 1, "2024-01-15", "Donation", "PR-002-B", 3200],
        ];
      }
      
      const worksheetData = [headers, ...sampleData];
      const worksheet = XLSX.utils.aoa_to_sheet(worksheetData);
      
      const colWidths = headers.map((h, i) => ({ wch: Math.max(h.length, 15) }));
      worksheet['!cols'] = colWidths;
      
      XLSX.utils.book_append_sheet(workbook, worksheet, "Template");
      
      const buffer = XLSX.write(workbook, { type: "buffer", bookType: "xlsx" });
      
      res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
      res.setHeader("Content-Disposition", `attachment; filename=bulk_upload_${mode}_template.xlsx`);
      res.send(buffer);
    } catch (error) {
      console.error("Error generating template:", error);
      res.status(500).json({ error: "Failed to generate template" });
    }
  });

  app.post("/api/catalog/bulk-upload/preview", upload.single("file"), async (req, res) => {
    try {
      const currentUser = await requireLocalAdmin(req, res);
      if (!currentUser) return;
      if (!req.file) {
        return res.status(400).json({ error: "No file uploaded" });
      }
      
      const mode = req.body.mode as string || "search";
      const workbook = XLSX.read(req.file.buffer, { type: "buffer" });
      const sheetName = workbook.SheetNames[0];
      const worksheet = workbook.Sheets[sheetName];
      const data = XLSX.utils.sheet_to_json(worksheet, { header: 1 }) as any[][];
      
      if (data.length < 2) {
        return res.status(400).json({ error: "File must contain at least one data row" });
      }
      
      const headers = data[0] as string[];
      const rows = data.slice(1);
      
      const result: any[] = [];
      let enriched = 0;
      let errors = 0;
      
      for (let i = 0; i < rows.length; i++) {
        const row = rows[i];
        if (!row || row.length === 0 || !row[1]) continue;
        
          const isbn = normalizeIsbn(String(row[1] || ""));
        if (!isbn) continue;
        
        let bookData: any = {
          rowId: i + 1,
          isbn,
          title: "",
          author: "",
          publisher: "",
          publishedYear: "",
          category: "General",
          resourceTypeId: null,
          format: "PHYSICAL",
          copies: parseInt(row[mode === "search" ? 3 : 8]) || 1,
          acquisitionDate: formatExcelDate(row[mode === "search" ? 4 : 9]),
          acquisitionSource: String(row[mode === "search" ? 5 : 10] || ""),
          shelfLocation: mode === "manual" ? String(row[11] || "") : "",
          price: mode === "manual" ? (parseInt(row[12]) || null) : null,
          status: "pending" as const,
        };
        
        if (mode === "manual") {
          bookData.title = String(row[2] || "");
          bookData.author = String(row[3] || "");
          bookData.publisher = String(row[4] || "");
          bookData.publishedYear = String(row[5] || "");
          bookData.category = String(row[6] || "General");
          bookData.format = String(row[7] || "PHYSICAL");
          bookData.status = bookData.title ? "enriched" : "pending";
          if (bookData.title) enriched++;
        } else {
          bookData.title = String(row[2] || "");
          
          try {
            const cleanIsbn = normalizeIsbn(isbn);
            const openLibUrl = `https://openlibrary.org/api/books?bibkeys=ISBN:${cleanIsbn}&format=json&jscmd=data`;
            const openLibResponse = await fetch(openLibUrl);
            
            if (openLibResponse.ok) {
              const openLibData = await openLibResponse.json();
              const bookKey = `ISBN:${cleanIsbn}`;
              
              if (openLibData[bookKey]) {
                const book = openLibData[bookKey];
                bookData.title = book.title || bookData.title;
                bookData.author = book.authors?.map((a: any) => a.name).join(', ') || "";
                bookData.publisher = book.publishers?.map((p: any) => p.name).join(', ') || "";
                bookData.publishedYear = book.publish_date ? book.publish_date.match(/\d{4}/)?.[0] || "" : "";
                bookData.category = book.subjects?.slice(0, 3).map((s: any) => s.name).join(', ') || "General";
                bookData.coverUrl = book.cover?.medium || null;
                bookData.source = "Open Library";
                bookData.status = "enriched";
                enriched++;
              }
            }
            
            if (bookData.status !== "enriched") {
              const googleResponse = await fetch(`https://www.googleapis.com/books/v1/volumes?q=isbn:${cleanIsbn}`);
              if (googleResponse.ok) {
                const googleData = await googleResponse.json();
                if (googleData.items && googleData.items.length > 0) {
                  const book = googleData.items[0].volumeInfo;
                  bookData.title = book.title || bookData.title;
                  bookData.author = book.authors?.join(', ') || "";
                  bookData.publisher = book.publisher || "";
                  bookData.publishedYear = book.publishedDate ? book.publishedDate.substring(0, 4) : "";
                  bookData.category = book.categories?.join(', ') || "General";
                  bookData.coverUrl = book.imageLinks?.thumbnail || null;
                  bookData.source = "Google Books";
                  bookData.status = "enriched";
                  enriched++;
                }
              }
            }
            
            if (bookData.status !== "enriched") {
              bookData.status = "error";
              bookData.errorMessage = "Could not find book details";
              errors++;
            }
          } catch (err) {
            bookData.status = "error";
            bookData.errorMessage = "API lookup failed";
            errors++;
          }
        }
        
        result.push(bookData);
      }
      
      res.json({
        rows: result,
        stats: {
          total: result.length,
          enriched,
          errors,
        },
        templateMode: mode,
      });
    } catch (error) {
      console.error("Error processing upload:", error);
      res.status(500).json({ error: "Failed to process uploaded file" });
    }
  });

  function formatExcelDate(value: any): string {
    if (!value) return new Date().toISOString().split('T')[0];
    if (typeof value === 'number') {
      const date = XLSX.SSF.parse_date_code(value);
      return `${date.y}-${String(date.m).padStart(2, '0')}-${String(date.d).padStart(2, '0')}`;
    }
    const dateStr = String(value);
    if (/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) return dateStr;
    return new Date().toISOString().split('T')[0];
  }

  function generateSSN(): string {
    const timestamp = Date.now().toString(36).toUpperCase();
    const random = crypto.randomBytes(3).toString('hex').toUpperCase();
    return `SSN-${timestamp}-${random}`;
  }

  app.post("/api/catalog/bulk-upload/commit", async (req, res) => {
    try {
      const currentUser = await requireLocalAdmin(req, res);
      if (!currentUser) return;
      const { rows, idempotencyKey } = req.body;
      
      if (!rows || !Array.isArray(rows) || rows.length === 0) {
        return res.status(400).json({ error: "No rows to import" });
      }
      
      let createdBooks = 0;
      let createdCopies = 0;
      let skippedRows = 0;
      const createdCopyIds: number[] = [];
      const errors: { rowId: number; message: string }[] = [];
      
      for (const row of rows) {
        try {
          if (!row.title || !row.isbn) {
            skippedRows++;
            errors.push({ rowId: row.rowId, message: "Missing title or ISBN" });
            continue;
          }
          
          const isbn = normalizeIsbn(String(row.isbn));
          if (!isbn) {
            skippedRows++;
            errors.push({ rowId: row.rowId, message: "ISBN is required" });
            continue;
          }

          const existingBooks = await storage.searchBooks(isbn);
          let bookId: number;
          
          if (existingBooks.length > 0) {
            bookId = existingBooks[0].id;
          } else {
            const newBook = await storage.createBook({
              isbn,
              title: row.title,
              author: row.author || "Unknown",
              publisher: row.publisher || null,
              publishedYear: row.publishedYear ? parseInt(row.publishedYear) : null,
              category: row.category || "General",
              resourceTypeId: row.resourceTypeId || null,
              format: row.format || "PHYSICAL",
              status: "AVAILABLE",
              coverUrl: row.coverUrl || null,
              shelfLocation: row.shelfLocation || null,
              marcRecord: null,
            });
            bookId = newBook.id;
            createdBooks++;
          }
          
          const copyCount = row.copies || 1;
          for (let c = 0; c < copyCount; c++) {
            const ssn = generateSSN();
            const barcode = `BC-${bookId}-${Date.now()}-${c}`;
            
            const createdCopy = await storage.createBookCopy({
              bookId,
              libraryId: null,
              barcode,
              internalSSN: ssn,
              callNumber: null,
              shelfLocation: row.shelfLocation || null,
              status: "AVAILABLE",
              condition: "GOOD",
              acquisitionDate: row.acquisitionDate ? new Date(row.acquisitionDate) : new Date(),
              acquisitionSource: row.acquisitionSource || null,
              price: row.price || null,
              notes: `Bulk imported on ${new Date().toISOString().split('T')[0]}`,
            });
            createdCopyIds.push(createdCopy.id);
            createdCopies++;
          }
        } catch (err: any) {
          errors.push({ rowId: row.rowId, message: err.message || "Import failed" });
        }
      }
      
      if ((await storage.getSystemConfig("accession_number_scope"))?.value === "ORGANIZATION") {
        await storage.assignMissingAccessionNumbers("ORGANIZATION", createdCopyIds);
      }
      logAudit(req, { category: 'CATALOG', action: 'BULK_UPLOAD', details: { createdBooks, createdCopies, skippedRows, errorCount: errors.length } });
      res.json({
        createdBooks,
        createdCopies,
        skippedRows,
        errors,
      });
    } catch (error) {
      console.error("Error committing bulk upload:", error);
      res.status(500).json({ error: "Failed to commit bulk upload" });
    }
  });

  // ===== Inventory Import API =====
  const inventoryImportUpload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 25 * 1024 * 1024 },
    fileFilter: (_req, file, cb) => {
      const allowed = [
        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "application/vnd.ms-excel",
        "application/octet-stream",
      ];
      cb(null, allowed.includes(file.mimetype) || /\.xlsx?$/i.test(file.originalname));
    },
  });

  app.get("/api/inventory-import/template", async (req, res) => {
    try {
      const currentUser = await requireLocalAdmin(req, res);
      if (!currentUser) return;
      const mode = req.query.mode === "GENERATE_SSN" ? "GENERATE_SSN" : "EXISTING_SSN";
      const buffer = createInventoryTemplate(mode);
      res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
      res.setHeader("Content-Disposition", `attachment; filename=inventory_import_${mode.toLocaleLowerCase()}.xlsx`);
      res.send(buffer);
    } catch (error) {
      console.error("Error generating inventory import template:", error);
      res.status(500).json({ error: "Failed to generate inventory import template" });
    }
  });

  app.post("/api/inventory-import/preview", inventoryImportUpload.single("file"), async (req, res) => {
    try {
      const currentUser = await requireLocalAdmin(req, res);
      if (!currentUser) return;
      pruneInventoryImportPreviews();
      if (!req.file) return res.status(400).json({ error: "No Excel workbook uploaded" });

      const mode: InventoryImportMode = req.body.mode === "GENERATE_SSN" ? "GENERATE_SSN" : "EXISTING_SSN";
      const workbook = XLSX.read(req.file.buffer, { type: "buffer", cellDates: true, raw: false });
      const bookSheet = readInventoryImportSheet(workbook, "Books", ["Book Ref", "ISBN", "Title", "Author"]);
      const secondSheet = readInventoryImportSheet(
        workbook,
        mode === "EXISTING_SSN" ? "Copies" : "Allocations",
        mode === "EXISTING_SSN"
          ? ["Book Ref", "Library Code", "Existing SSN"]
          : ["Book Ref", "Library Code", "Copy Count"],
      );
      const errors = [...bookSheet.errors, ...secondSheet.errors];
      if (bookSheet.rows.length > INVENTORY_IMPORT_MAX_ROWS || secondSheet.rows.length > INVENTORY_IMPORT_MAX_ROWS) {
        errors.push({
          sheet: "Workbook",
          row: 1,
          message: `Each worksheet may contain at most ${INVENTORY_IMPORT_MAX_ROWS.toLocaleString()} data rows`,
          severity: "error",
        });
      }

      const [libraries] = await Promise.all([
        storage.getAllLibraries(),
      ]);
      const librariesByCode = new Map(libraries.map((library) => [library.code.toLocaleLowerCase(), library]));
      const booksByRef = new Map<string, InventoryImportBook>();
      const booksByIsbnInImport = new Map<string, number>();
      const normalizedBooks: InventoryImportBook[] = [];

      for (const sourceRow of bookSheet.rows) {
        const bookRef = importValue(sourceRow.values, "Book Ref");
        const isbn = normalizeIsbn(importValue(sourceRow.values, "ISBN"));
        const title = importValue(sourceRow.values, "Title");
        const author = importValue(sourceRow.values, "Author");
        const formatValue = importValue(sourceRow.values, "Format").toUpperCase() || "PHYSICAL";
        const format = ["PHYSICAL", "EBOOK", "AUDIOBOOK"].includes(formatValue)
          ? formatValue as InventoryImportBook["format"]
          : "PHYSICAL";
        const book: InventoryImportBook = {
          bookRef,
          isbn,
          title,
          author,
          publisher: importValue(sourceRow.values, "Publisher") || null,
          publishedYear: parseImportInteger(importValue(sourceRow.values, "Published Year")),
          category: importValue(sourceRow.values, "Category") || "General",
          format,
          shelfLocation: importValue(sourceRow.values, "Shelf Location") || null,
          existingBookId: null,
        };
        if (!bookRef) errors.push({ sheet: "Books", row: sourceRow.rowNumber, message: "Book Ref is required", severity: "error" });
        if (!isbn) errors.push({ sheet: "Books", row: sourceRow.rowNumber, message: "ISBN is required", severity: "error" });
        if (!title) errors.push({ sheet: "Books", row: sourceRow.rowNumber, message: "Title is required", severity: "error" });
        if (!author) errors.push({ sheet: "Books", row: sourceRow.rowNumber, message: "Author is required", severity: "error" });
        if (isbn && booksByIsbnInImport.has(isbn)) {
          errors.push({
            sheet: "Books",
            row: sourceRow.rowNumber,
            message: `ISBN "${isbn}" is duplicated in the workbook`,
            severity: "error",
          });
        } else if (isbn) {
          booksByIsbnInImport.set(isbn, sourceRow.rowNumber);
        }
        if (bookRef && booksByRef.has(bookRef.toLocaleLowerCase())) {
          errors.push({ sheet: "Books", row: sourceRow.rowNumber, message: `Book Ref "${bookRef}" is duplicated`, severity: "error" });
        } else if (bookRef) {
          booksByRef.set(bookRef.toLocaleLowerCase(), book);
          normalizedBooks.push(book);
        }
      }

      const existingBooks: Awaited<ReturnType<typeof storage.getBooksByIsbns>> = [];
      const importIsbns = Array.from(new Set(normalizedBooks.map((book) => book.isbn).filter(Boolean)));
      for (let index = 0; index < importIsbns.length; index += 500) {
        existingBooks.push(...await storage.getBooksByIsbns(importIsbns.slice(index, index + 500)));
      }
      const booksByIsbn = new Map(existingBooks.map((book) => [normalizeIsbn(book.isbn), book]));
      for (const book of normalizedBooks) {
        book.existingBookId = booksByIsbn.get(book.isbn)?.id ?? null;
      }

      const normalizedCopies: InventoryImportCopy[] = [];
      const normalizedAllocations: InventoryImportAllocation[] = [];
      const seenSsns = new Set<string>();
      const seenBarcodes = new Set<string>();
      let copyCount = 0;
      for (const sourceRow of secondSheet.rows) {
        const bookRef = importValue(sourceRow.values, "Book Ref");
        const libraryCode = importValue(sourceRow.values, "Library Code");
        const book = booksByRef.get(bookRef.toLocaleLowerCase());
        const library = librariesByCode.get(libraryCode.toLocaleLowerCase());
        if (!book) errors.push({ sheet: mode === "EXISTING_SSN" ? "Copies" : "Allocations", row: sourceRow.rowNumber, message: `Book Ref "${bookRef}" was not found in Books`, severity: "error" });
        if (!library) errors.push({ sheet: mode === "EXISTING_SSN" ? "Copies" : "Allocations", row: sourceRow.rowNumber, message: `Active library "${libraryCode}" was not found`, severity: "error" });
        if (!book || !library) continue;

        if (mode === "EXISTING_SSN") {
          const existingSSN = importValue(sourceRow.values, "Existing SSN");
          const existingBarcode = importValue(sourceRow.values, "Existing Barcode") || null;
          const statusValue = importValue(sourceRow.values, "Status").toUpperCase() || "AVAILABLE";
          const status = ["AVAILABLE", "CHECKED_OUT", "LOST", "DAMAGED", "IN_TRANSIT", "RESERVED"].includes(statusValue)
            ? statusValue as InventoryImportCopy["status"]
            : "AVAILABLE";
          const ssnKey = existingSSN.toLocaleLowerCase();
          const barcodeKey = existingBarcode?.toLocaleLowerCase();
          if (!existingSSN) errors.push({ sheet: "Copies", row: sourceRow.rowNumber, message: "Existing SSN is required", severity: "error" });
          if (existingSSN && seenSsns.has(ssnKey)) errors.push({ sheet: "Copies", row: sourceRow.rowNumber, message: `Existing SSN "${existingSSN}" is duplicated in the workbook`, severity: "error" });
          if (existingSSN) seenSsns.add(ssnKey);
          if (barcodeKey && seenBarcodes.has(barcodeKey)) errors.push({ sheet: "Copies", row: sourceRow.rowNumber, message: `Existing Barcode "${existingBarcode}" is duplicated in the workbook`, severity: "error" });
          if (barcodeKey) seenBarcodes.add(barcodeKey);
          normalizedCopies.push({
            rowNumber: sourceRow.rowNumber,
            bookRef,
            libraryCode: library.code,
            existingSSN: existingSSN || null,
            existingBarcode,
            shelfLocation: importValue(sourceRow.values, "Shelf Location") || book.shelfLocation,
            status,
            acquisitionDate: parseImportDate(importValue(sourceRow.values, "Acquisition Date")),
            acquisitionSource: importValue(sourceRow.values, "Acquisition Source") || null,
            price: parseImportPrice(importValue(sourceRow.values, "Price")),
          });
          copyCount += 1;
        } else {
          const requestedCount = parseImportInteger(importValue(sourceRow.values, "Copy Count")) ?? 0;
          if (requestedCount < 1) errors.push({ sheet: "Allocations", row: sourceRow.rowNumber, message: "Copy Count must be at least 1", severity: "error" });
          const safeCount = Math.max(requestedCount, 0);
          const prefix = importValue(sourceRow.values, "SSN Prefix") || library.code;
          normalizedAllocations.push({
            rowNumber: sourceRow.rowNumber,
            bookRef,
            libraryCode: library.code,
            copyCount: safeCount,
            ssnPrefix: prefix,
            shelfLocation: importValue(sourceRow.values, "Shelf Location") || book.shelfLocation,
            acquisitionDate: parseImportDate(importValue(sourceRow.values, "Acquisition Date")),
            acquisitionSource: importValue(sourceRow.values, "Acquisition Source") || null,
            price: parseImportPrice(importValue(sourceRow.values, "Price")),
          });
          copyCount += safeCount;
        }
      }

      if (copyCount > INVENTORY_IMPORT_MAX_COPIES) {
        errors.push({
          sheet: mode === "EXISTING_SSN" ? "Copies" : "Allocations",
          row: 1,
          message: `This workbook requests ${copyCount.toLocaleString()} copies; the limit is ${INVENTORY_IMPORT_MAX_COPIES.toLocaleString()}`,
          severity: "error",
        });
      }

      const identifiers = mode === "EXISTING_SSN"
        ? normalizedCopies.flatMap((copy) => [copy.existingSSN, copy.existingBarcode]).filter((value): value is string => Boolean(value))
        : [];
      const identifierRows = new Map<string, number>();
      normalizedCopies.forEach((copy) => {
        [copy.existingSSN, copy.existingBarcode].filter((value): value is string => Boolean(value)).forEach((identifier) => {
          identifierRows.set(identifier.toLocaleLowerCase(), copy.rowNumber);
        });
      });
      for (let index = 0; index < identifiers.length; index += 500) {
        const existingCopies = await storage.getBookCopiesByIdentifiers(identifiers.slice(index, index + 500));
        for (const existingCopy of existingCopies) {
          const identifiersForCopy = [existingCopy.barcode, existingCopy.internalSSN, existingCopy.userDefinedSSN]
            .filter((value): value is string => Boolean(value))
            .map((value) => value.toLocaleLowerCase());
          const match = identifiers.find((identifier) => identifiersForCopy.includes(identifier.toLocaleLowerCase()));
          if (match) errors.push({ sheet: "Copies", row: identifierRows.get(match.toLocaleLowerCase()) ?? 1, message: `Identifier "${match}" is already used by copy ${existingCopy.id}`, severity: "error" });
        }
      }

      const errorCount = errors.filter((error) => error.severity === "error").length;
      const token = crypto.randomBytes(18).toString("hex");
      const preview: InventoryImportPreview = {
        mode,
        books: normalizedBooks,
        copies: normalizedCopies,
        allocations: normalizedAllocations,
        stats: {
          books: normalizedBooks.length,
          existingBooks: normalizedBooks.filter((book) => book.existingBookId !== null).length,
          newBooks: normalizedBooks.filter((book) => book.existingBookId === null).length,
          copies: copyCount,
          libraries: new Set([
            ...normalizedCopies.map((copy) => copy.libraryCode),
            ...normalizedAllocations.map((allocation) => allocation.libraryCode),
          ]).size,
          errors: errorCount,
          warnings: errors.filter((error) => error.severity === "warning").length,
        },
        errors,
        createdAt: Date.now(),
        status: "READY",
      };
      inventoryImportPreviews.set(token, preview);
      res.json({
        previewToken: token,
        mode,
        stats: preview.stats,
        errors: errors.slice(0, 250),
        sampleRows: (mode === "EXISTING_SSN" ? normalizedCopies : normalizedAllocations).slice(0, 100),
        truncatedErrors: errors.length > 250,
      });
    } catch (error) {
      console.error("Error previewing inventory import:", error);
      res.status(500).json({ error: "Failed to preview inventory import" });
    }
  });

  app.post("/api/inventory-import/commit", async (req, res) => {
    try {
      const currentUser = await requireLocalAdmin(req, res);
      if (!currentUser) return;
      pruneInventoryImportPreviews();
      const previewToken = typeof req.body?.previewToken === "string" ? req.body.previewToken : "";
      const preview = inventoryImportPreviews.get(previewToken);
      if (!preview) return res.status(404).json({ error: "Import preview expired. Upload the workbook again." });
      if (preview.status === "COMPLETED") return res.json(preview.result);
      if (preview.stats.errors > 0) return res.status(400).json({ error: "Resolve all validation errors before importing" });

      const [libraries] = await Promise.all([storage.getAllLibraries()]);
      const librariesByCode = new Map(libraries.map((library) => [library.code.toLocaleLowerCase(), library]));
      const currentBooks: Awaited<ReturnType<typeof storage.getBooksByIsbns>> = [];
      const importIsbns = Array.from(new Set(preview.books.map((book) => book.isbn).filter(Boolean)));
      for (let index = 0; index < importIsbns.length; index += 500) {
        currentBooks.push(...await storage.getBooksByIsbns(importIsbns.slice(index, index + 500)));
      }
      const booksByIsbn = new Map(currentBooks.map((book) => [normalizeIsbn(book.isbn), book]));
      const tokenLabel = sanitizeImportToken(previewToken.slice(0, 10).toUpperCase());
      let createdBooks = 0;
      let createdCopies = 0;
      const createdCopyIds: number[] = [];
      const errors: Array<{ row: number; message: string }> = [];
      const resolvedBookIds = new Map<string, number>();

      for (const book of preview.books) {
        let bookId = book.existingBookId ?? booksByIsbn.get(book.isbn)?.id;
        if (!bookId) {
          const created = await storage.createBook({
            isbn: book.isbn,
            title: book.title,
            author: book.author,
            publisher: book.publisher,
            publishedYear: book.publishedYear,
            category: book.category,
            resourceTypeId: null,
            format: book.format,
            status: "AVAILABLE",
            coverUrl: null,
            shelfLocation: book.shelfLocation,
            marcRecord: null,
          });
          bookId = created.id;
          booksByIsbn.set(book.isbn, created);
          createdBooks += 1;
        }
        resolvedBookIds.set(book.bookRef.toLocaleLowerCase(), bookId);
      }

      const createCopy = async (bookRef: string, libraryCode: string, rowNumber: number, copyNumber: number, details: {
        existingSSN?: string | null;
        existingBarcode?: string | null;
        shelfLocation: string | null;
        status: InventoryImportCopy["status"];
        acquisitionDate: Date | null;
        acquisitionSource: string | null;
        price: number | null;
        ssnPrefix?: string;
      }) => {
        const bookId = resolvedBookIds.get(bookRef.toLocaleLowerCase());
        const library = librariesByCode.get(libraryCode.toLocaleLowerCase());
        if (!bookId || !library) throw new Error("Book or library could not be resolved");
        const sequence = String(copyNumber).padStart(6, "0");
        const generatedBarcode = `INV-${tokenLabel}-${sequence}`;
        const generatedSSN = `SSN-${sanitizeImportToken(details.ssnPrefix || "IMPORT")}-${tokenLabel}-${sequence}`;
        const createdCopy = await storage.createBookCopy({
          bookId,
          libraryId: library.id,
          barcode: details.existingBarcode || generatedBarcode,
          internalSSN: generatedSSN,
          userDefinedSSN: details.existingSSN || null,
          callNumber: null,
          shelfLocation: details.shelfLocation,
          status: details.status,
          condition: "GOOD",
          acquisitionDate: details.acquisitionDate,
          acquisitionSource: details.acquisitionSource,
          price: details.price,
          notes: `Inventory import ${previewToken}`,
          allocatedAt: new Date(),
        });
        createdCopyIds.push(createdCopy.id);
        createdCopies += 1;
      };

      let sequence = 0;
      if (preview.mode === "EXISTING_SSN") {
        for (const copy of preview.copies) {
          try {
            sequence += 1;
            await createCopy(copy.bookRef, copy.libraryCode, copy.rowNumber, sequence, copy);
          } catch (error) {
            errors.push({ row: copy.rowNumber, message: error instanceof Error ? error.message : "Copy creation failed" });
          }
        }
      } else {
        for (const allocation of preview.allocations) {
          for (let copyNumber = 0; copyNumber < allocation.copyCount; copyNumber += 1) {
            try {
              sequence += 1;
              await createCopy(allocation.bookRef, allocation.libraryCode, allocation.rowNumber, sequence, {
                existingSSN: null,
                existingBarcode: null,
                shelfLocation: allocation.shelfLocation,
                status: "AVAILABLE",
                acquisitionDate: allocation.acquisitionDate,
                acquisitionSource: allocation.acquisitionSource,
                price: allocation.price,
                ssnPrefix: allocation.ssnPrefix,
              });
            } catch (error) {
              errors.push({ row: allocation.rowNumber, message: error instanceof Error ? error.message : "Copy creation failed" });
              break;
            }
          }
        }
      }

      const accessionScope = (await storage.getSystemConfig("accession_number_scope"))?.value;
      if (accessionScope === "ORGANIZATION" || accessionScope === "LIBRARY") {
        await storage.assignMissingAccessionNumbers(accessionScope, createdCopyIds);
      }
      const result = {
        success: errors.length === 0,
        previewToken,
        mode: preview.mode,
        createdBooks,
        createdCopies,
        failedRows: errors.length,
        errors: errors.slice(0, 250),
      };
      preview.status = "COMPLETED";
      preview.result = result;
      logAudit(req, {
        category: "INVENTORY",
        action: "INVENTORY_IMPORT",
        details: { ...result, totalRequestedCopies: preview.stats.copies },
      });
      res.json(result);
    } catch (error) {
      console.error("Error committing inventory import:", error);
      res.status(500).json({ error: error instanceof Error ? error.message : "Failed to commit inventory import" });
    }
  });

  // ===== SSO Authentication API =====
  app.get("/api/sso/callback", async (req, res) => {
    try {
      const { token } = req.query;
      
      if (!token || typeof token !== 'string') {
        logAudit(req, { category: 'AUTHENTICATION', action: 'SSO_LOGIN_FAILED', status: 'FAILURE', details: { reason: 'Missing or invalid token' } });
        return res.redirect('/login?error=invalid_token');
      }

      const { 
        decodeToken, 
        verifyTokenSignature, 
        signatureDiagnostics,
        isTokenExpired, 
        mapERPUserToLibraryUser,
        generateSessionId,
        verifySecretKey,
        isOriginWhitelisted
      } = await import('./sso');
      
      const payload = decodeToken(token);
      if (!payload) {
        logAudit(req, { category: 'AUTHENTICATION', action: 'SSO_LOGIN_FAILED', status: 'FAILURE', details: { reason: 'Invalid token format' } });
        return res.redirect('/login?error=invalid_token');
      }

      if (isTokenExpired(payload.timestamp)) {
        logAudit(req, { category: 'AUTHENTICATION', action: 'SSO_LOGIN_FAILED', status: 'FAILURE', details: { reason: 'Token expired', appId: payload.appId } });
        return res.redirect('/login?error=token_expired');
      }

      const integration = await storage.getErpIntegrationByAppId(payload.appId);
      if (!integration) {
        logAudit(req, { category: 'AUTHENTICATION', action: 'SSO_LOGIN_FAILED', status: 'FAILURE', details: { reason: 'Unknown application ID', appId: payload.appId } });
        return res.redirect('/login?error=invalid_integration');
      }

      if (!integration.isActive) {
        logAudit(req, { category: 'AUTHENTICATION', action: 'SSO_LOGIN_FAILED', status: 'FAILURE', details: { reason: 'ERP integration disabled', appId: payload.appId } });
        return res.redirect('/login?error=integration_disabled');
      }

      const whitelist = await storage.getWhitelistByIntegration(integration.id);
      const origin = req.headers.origin;
      const referer = req.headers.referer;
      
      if (!isOriginWhitelisted(origin, referer, whitelist)) {
        logAudit(req, { category: 'AUTHENTICATION', action: 'SSO_LOGIN_FAILED', status: 'FAILURE', details: { reason: 'Origin not whitelisted', appId: payload.appId, origin, referer } });
        return res.redirect('/login?error=origin_blocked');
      }

      if (!verifyTokenSignature(payload, integration.secretKey)) {
        const diag = signatureDiagnostics(payload, integration.secretKey);
        const payloadFields = Object.fromEntries(
          Object.entries(payload).filter(([k]) => k !== 'signature')
        );
        logAudit(req, {
          category: 'AUTHENTICATION',
          action: 'SSO_LOGIN_FAILED',
          status: 'FAILURE',
          details: {
            reason: 'Invalid token signature',
            appId: payload.appId,
            rawToken: token,
            receivedPayloadFields: payloadFields,
            receivedSignature: payload.signature,
            signatureStrategiesTried: diag.candidates.map(c => ({
              strategy: c.strategy,
              dataToSign: c.dataToSign,
              expectedSignature: c.expected,
            })),
          },
        });
        return res.redirect('/login?error=auth_failed');
      }

      const mappingResult = mapERPUserToLibraryUser(payload);
      
      if (!mappingResult.success || !mappingResult.user) {
        logAudit(req, { category: 'AUTHENTICATION', action: 'SSO_LOGIN_FAILED', status: 'FAILURE', details: { reason: 'Role mapping failed', appId: payload.appId, error: mappingResult.error } });
        return res.redirect('/login?error=access_denied');
      }
      
      const mappedUser = mappingResult.user;
      
      let user = await storage.getUserByExternalId(mappedUser.externalId, integration.id);
      
      if (!user) {
        const orphanedUser = await storage.getUserByExternalIdOnly(mappedUser.externalId);
        if (orphanedUser) {
          await storage.updateUser(orphanedUser.id, { erpIntegrationId: integration.id });
          user = { ...orphanedUser, erpIntegrationId: integration.id };
        }
      }

      if (!user) {
        if (mappedUser.category === 'STAFF') {
          logAudit(req, { category: 'AUTHENTICATION', action: 'SSO_LOGIN_FAILED', status: 'FAILURE', details: { reason: 'Staff not provisioned', appId: payload.appId, externalId: mappedUser.externalId } });
          return res.redirect('/login?error=not_provisioned');
        }
        
        const username = `${mappedUser.externalId}_${integration.id}`;
        user = await storage.createUser({
          username,
          email: mappedUser.email,
          name: mappedUser.name,
          category: mappedUser.category,
          role: mappedUser.role,
          status: 'ACTIVE',
          department: mappedUser.department || null,
          employeeId: mappedUser.employeeId || null,
          studentId: mappedUser.studentId || null,
          externalId: mappedUser.externalId,
          erpIntegrationId: integration.id,
        });
      } else {
        if (user.status === 'INACTIVE') {
          logAudit(req, { category: 'AUTHENTICATION', action: 'SSO_LOGIN_FAILED', status: 'FAILURE', userId: user.id, userName: user.username, details: { reason: 'Inactive account', appId: payload.appId, category: user.category } });
          return res.redirect('/login?error=account_inactive');
        }
        
        // Update user info on login
        await storage.updateUser(user.id, {
          name: mappedUser.name,
          email: mappedUser.email,
          department: mappedUser.department || null,
        });
      }

      await storage.updateUserLastLogin(user.id);

      const sessionId = generateSessionId();
      const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000);
      
      await storage.createSession({
        id: sessionId,
        userId: user.id,
        erpIntegrationId: integration.id,
        expiresAt,
        ipAddress: req.ip || null,
        userAgent: req.headers['user-agent'] || null,
      });

      res.cookie('session_id', sessionId, {
        httpOnly: true,
        sameSite: 'none',
        secure: true,
        maxAge: 24 * 60 * 60 * 1000,
        path: '/'
      });

      logAudit(req, { category: 'AUTHENTICATION', action: 'SSO_LOGIN_SUCCESS', userId: user.id, userName: user.username, details: { appId: payload.appId, role: user.role, category: user.category } });

      res.redirect('/dashboard');
    } catch (error) {
      console.error("SSO callback error:", error);
      res.redirect('/login?error=sso_failed');
    }
  });

  app.get("/api/sso/session", async (req, res) => {
    try {
      const sessionId = getSessionId(req);
      
      if (!sessionId) {
        return res.json({ authenticated: false });
      }

      const result = await storage.getSessionWithUser(sessionId);
      
      if (!result) {
        return res.json({ authenticated: false });
      }

      if (new Date(result.session.expiresAt) < new Date()) {
        await storage.deleteSession(sessionId);
        res.clearCookie('session_id');
        return res.json({ authenticated: false });
      }

      const { password, ...safeUser } = result.user;
      res.json({ 
        authenticated: true, 
        user: safeUser,
        sessionExpiresAt: result.session.expiresAt
      });
    } catch (error) {
      console.error("Session check error:", error);
      res.status(500).json({ error: "Failed to check session" });
    }
  });

  app.post("/api/sso/logout", async (req, res) => {
    try {
      const sessionId = getSessionId(req);
      
      let logUserId: number | undefined;
      let logUserName: string | undefined;
      if (sessionId) {
        const sessionData = await storage.getSessionWithUser(sessionId);
        if (sessionData) {
          logUserId = sessionData.user.id;
          logUserName = sessionData.user.username;
        }
        await storage.deleteSession(sessionId);
        res.clearCookie('session_id');
      }

      logAudit(req, { category: 'AUTHENTICATION', action: 'LOGOUT', userId: logUserId, userName: logUserName, details: { method: 'SSO' } });
      res.json({ success: true });
    } catch (error) {
      console.error("Logout error:", error);
      res.status(500).json({ error: "Logout failed" });
    }
  });

  // Get current authenticated user
  app.get("/api/auth/me", async (req, res) => {
    try {
      const sessionId = getSessionId(req);
      
      if (!sessionId) {
        return res.status(401).json({ authenticated: false });
      }

      const result = await storage.getSessionWithUser(sessionId);
      
      if (!result || result.session.expiresAt < new Date()) {
        res.clearCookie('session_id');
        return res.status(401).json({ authenticated: false });
      }

      res.json({
        authenticated: true,
        user: {
          id: result.user.id,
          username: result.user.username,
          name: result.user.name,
          email: result.user.email,
          role: result.user.role,
          category: result.user.category,
          isLocalUser: !result.user.erpIntegrationId && !!result.user.password,
          moduleRestrictions: result.user.moduleRestrictions ?? [],
        },
      });
    } catch (error) {
      console.error("Auth check error:", error);
      res.status(500).json({ error: "Failed to check authentication" });
    }
  });

  // Change password endpoint (only for local users)
  app.post("/api/auth/change-password", async (req, res) => {
    try {
      const sessionId = getSessionId(req);
      
      if (!sessionId) {
        return res.status(401).json({ error: "Not authenticated" });
      }

      const result = await storage.getSessionWithUser(sessionId);
      
      if (!result || result.session.expiresAt < new Date()) {
        return res.status(401).json({ error: "Session expired" });
      }

      const user = result.user;

      // Check if user is a local user (has password and no ERP integration)
      if (user.erpIntegrationId) {
        logAudit(req, { category: 'AUTHENTICATION', action: 'PASSWORD_CHANGE_FAILED', status: 'FAILURE', userId: user.id, userName: user.username, details: { reason: 'ERP user cannot change password locally' } });
        return res.status(403).json({ 
          error: "ERP users cannot change password here. Please use your organization's portal." 
        });
      }

      if (!user.password) {
        logAudit(req, { category: 'AUTHENTICATION', action: 'PASSWORD_CHANGE_FAILED', status: 'FAILURE', userId: user.id, userName: user.username, details: { reason: 'SSO-only account' } });
        return res.status(403).json({ 
          error: "This account uses SSO authentication." 
        });
      }

      const { currentPassword, newPassword } = req.body;
      
      if (!currentPassword || !newPassword) {
        return res.status(400).json({ error: "Current and new password are required" });
      }

      if (newPassword.length < 6) {
        return res.status(400).json({ error: "New password must be at least 6 characters" });
      }

      // Verify current password
      const { verifyPassword, hashPassword } = await import('./sso');
      if (!verifyPassword(currentPassword, user.password)) {
        logAudit(req, { category: 'AUTHENTICATION', action: 'PASSWORD_CHANGE_FAILED', status: 'FAILURE', userId: user.id, userName: user.username, details: { reason: 'Incorrect current password' } });
        return res.status(401).json({ error: "Current password is incorrect" });
      }

      // Update password
      const hashedNewPassword = hashPassword(newPassword);
      await storage.updateUser(user.id, { password: hashedNewPassword });

      logAudit(req, { category: 'AUTHENTICATION', action: 'PASSWORD_CHANGED', userId: user.id, userName: user.username });
      res.json({ success: true, message: "Password changed successfully" });
    } catch (error) {
      console.error("Change password error:", error);
      res.status(500).json({ error: "Failed to change password" });
    }
  });

  app.post("/api/auth/forgot-password", async (req, res) => {
    try {
      const { identifier } = req.body;
      if (!identifier) {
        return res.status(400).json({ error: "Username or email is required" });
      }

      let user = await storage.getUserByUsername(identifier);
      if (!user) {
        user = await storage.getUserByEmail(identifier);
      }

      if (!user || !user.password) {
        return res.status(404).json({ error: "No account found with that username or email" });
      }

      if (user.status === "INACTIVE") {
        return res.status(403).json({ error: "This account has been deactivated" });
      }

      const otp = Math.floor(100000 + Math.random() * 900000).toString();
      const expiresAt = new Date(Date.now() + 10 * 60 * 1000);

      await db.update(passwordResetOtps)
        .set({ used: true })
        .where(and(eq(passwordResetOtps.userId, user.id), eq(passwordResetOtps.used, false)));

      await db.insert(passwordResetOtps).values({
        userId: user.id,
        otp,
        expiresAt,
      });

      let attempts: NotificationAttempt[] = [];
      try {
        attempts = await emitNotification(storage, {
          eventId: "PASSWORD_RESET_OTP",
          recipient: user.email,
          recipientsByChannel: {
            EMAIL: user.email,
            SMS: user.phone || "",
            WHATSAPP: user.phone || "",
          },
          values: {
            name: user.name,
            firstName: user.name.trim().split(/\s+/)[0] || user.name,
            username: user.username,
            otp,
            expiresAt: expiresAt.toISOString(),
            message: `Your password reset code is ${otp}. It expires at ${expiresAt.toISOString()}.`,
          },
        });
      } catch (notificationError) {
        await db.update(passwordResetOtps)
          .set({ used: true })
          .where(and(eq(passwordResetOtps.userId, user.id), eq(passwordResetOtps.used, false)));
        const reason = notificationError instanceof Error ? notificationError.message : "Notification delivery failed";
        return res.status(502).json({ error: `Password reset notification could not be sent: ${reason}` });
      }

      const sent = attempts.some((attempt) => attempt.status === "SENT");
      if (!sent) {
        await db.update(passwordResetOtps)
          .set({ used: true })
          .where(and(eq(passwordResetOtps.userId, user.id), eq(passwordResetOtps.used, false)));
        const reason = attempts.map((attempt) => attempt.error).filter(Boolean).join("; ") || "No active notification route is configured";
        return res.status(502).json({ error: `Password reset notification could not be sent: ${reason}` });
      }

      const maskedEmail = user.email.replace(/(.{2})(.*)(@.*)/, "$1***$3");

      await logAudit(req, {
        userId: user.id,
        userName: user.username,
        action: "Password reset OTP requested",
        category: "AUTHENTICATION",
        status: "SUCCESS",
        details: { email: maskedEmail },
      });

      res.json({
        success: true,
        email: maskedEmail,
        channels: attempts.filter((attempt) => attempt.status === "SENT").map((attempt) => attempt.channel),
        message: `Password reset code sent to ${maskedEmail}`,
      });
    } catch (error: any) {
      console.error("Forgot password error:", error);
      res.status(500).json({ error: "An unexpected error occurred. Please try again." });
    }
  });

  app.post("/api/auth/verify-otp", async (req, res) => {
    try {
      const { identifier, otp } = req.body;
      if (!identifier || !otp) {
        return res.status(400).json({ error: "Username/email and OTP are required" });
      }

      let user = await storage.getUserByUsername(identifier);
      if (!user) {
        user = await storage.getUserByEmail(identifier);
      }
      if (!user) {
        return res.status(404).json({ error: "No account found" });
      }

      const [resetRecord] = await db.select().from(passwordResetOtps)
        .where(and(
          eq(passwordResetOtps.userId, user.id),
          eq(passwordResetOtps.otp, otp),
          eq(passwordResetOtps.used, false),
          gt(passwordResetOtps.expiresAt, new Date())
        ));

      if (!resetRecord) {
        return res.status(400).json({ error: "Invalid or expired OTP. Please request a new one." });
      }

      const resetToken = crypto.randomBytes(32).toString('hex');

      await db.update(passwordResetOtps)
        .set({ used: true })
        .where(eq(passwordResetOtps.id, resetRecord.id));

      res.json({ success: true, resetToken, userId: user.id });
    } catch (error) {
      console.error("Verify OTP error:", error);
      res.status(500).json({ error: "Failed to verify OTP" });
    }
  });

  app.get("/api/auth/password-setup", async (req, res) => {
    try {
      const token = typeof req.query.token === "string" ? req.query.token : "";
      if (!token) return res.status(400).json({ error: "Password setup token is required" });
      const tokenHash = crypto.createHash("sha256").update(token).digest("hex");
      const [setupRecord] = await db.select().from(passwordSetupTokens)
        .where(and(
          eq(passwordSetupTokens.tokenHash, tokenHash),
          eq(passwordSetupTokens.used, false),
          gt(passwordSetupTokens.expiresAt, new Date()),
        ));
      if (!setupRecord) return res.status(400).json({ error: "This password setup link is invalid or has expired." });
      const user = await storage.getUser(setupRecord.userId);
      if (!user || user.password) return res.status(400).json({ error: "This password setup link is no longer available." });
      res.json({
        valid: true,
        user: { name: user.name, username: user.username, email: user.email },
        expiresAt: setupRecord.expiresAt,
      });
    } catch (error) {
      console.error("Password setup validation error:", error);
      res.status(500).json({ error: "Failed to validate password setup link" });
    }
  });

  app.post("/api/auth/password-setup", async (req, res) => {
    try {
      const { token, newPassword, confirmPassword } = req.body;
      if (!token || !newPassword || !confirmPassword) {
        return res.status(400).json({ error: "All fields are required" });
      }
      if (newPassword !== confirmPassword) {
        return res.status(400).json({ error: "Passwords do not match" });
      }
      if (newPassword.length < 8) {
        return res.status(400).json({ error: "Password must be at least 8 characters" });
      }
      if (!/[a-zA-Z]/.test(newPassword) || !/[0-9]/.test(newPassword)) {
        return res.status(400).json({ error: "Password must contain both letters and numbers" });
      }

      const tokenHash = crypto.createHash("sha256").update(String(token)).digest("hex");
      const [setupRecord] = await db.select().from(passwordSetupTokens)
        .where(eq(passwordSetupTokens.tokenHash, tokenHash));
      if (!setupRecord || setupRecord.used || setupRecord.expiresAt <= new Date()) {
        return res.status(400).json({ error: "This password setup link is invalid or has expired." });
      }
      const user = await storage.getUser(setupRecord.userId);
      if (!user || user.password) {
        return res.status(400).json({ error: "This password setup link is no longer available." });
      }

      const { hashPassword } = await import("./sso");
      const passwordUpdate = await db.update(users)
        .set({ password: hashPassword(newPassword) })
        .where(and(
          eq(users.id, user.id),
          or(isNull(users.password), eq(users.password, "")),
        ));
      if ((passwordUpdate.rowCount ?? 0) === 0) {
        return res.status(400).json({ error: "This password setup link is no longer available." });
      }
      await db.update(passwordSetupTokens)
        .set({ used: true })
        .where(and(
          eq(passwordSetupTokens.id, setupRecord.id),
          eq(passwordSetupTokens.used, false),
          gt(passwordSetupTokens.expiresAt, new Date()),
        ));
      await logAudit(req, {
        userId: user.id,
        userName: user.username,
        action: "PASSWORD_SETUP_COMPLETED",
        category: "AUTHENTICATION",
        status: "SUCCESS",
        details: { method: "EMAIL_INVITATION" },
      });
      res.json({ success: true, message: "Your password has been set successfully." });
    } catch (error) {
      console.error("Password setup error:", error);
      res.status(500).json({ error: "Failed to set password" });
    }
  });

  app.post("/api/auth/reset-password", async (req, res) => {
    try {
      const { identifier, resetToken, newPassword, confirmPassword } = req.body;

      if (!identifier || !resetToken || !newPassword || !confirmPassword) {
        return res.status(400).json({ error: "All fields are required" });
      }

      if (newPassword !== confirmPassword) {
        return res.status(400).json({ error: "Passwords do not match" });
      }

      if (newPassword.length < 6) {
        return res.status(400).json({ error: "Password must be at least 6 characters" });
      }

      const hasLetters = /[a-zA-Z]/.test(newPassword);
      const hasNumbers = /[0-9]/.test(newPassword);
      if (!hasLetters || !hasNumbers) {
        return res.status(400).json({ error: "Password must contain both letters and numbers" });
      }

      let user = await storage.getUserByUsername(identifier);
      if (!user) {
        user = await storage.getUserByEmail(identifier);
      }
      if (!user) {
        return res.status(404).json({ error: "No account found" });
      }

      const { hashPassword } = await import('./sso');
      const hashedPassword = hashPassword(newPassword);
      await storage.updateUser(user.id, { password: hashedPassword });

      await logAudit(req, {
        userId: user.id,
        userName: user.username,
        action: "Password reset completed via OTP",
        category: "AUTHENTICATION",
        status: "SUCCESS",
        details: {},
      });

      res.json({ success: true, message: "Password reset successfully. You can now log in with your new password." });
    } catch (error) {
      console.error("Reset password error:", error);
      res.status(500).json({ error: "Failed to reset password" });
    }
  });

  // Logout endpoint
  app.post("/api/auth/logout", async (req, res) => {
    try {
      const sessionId = getSessionId(req);
      
      let logUserId: number | undefined;
      let logUserName: string | undefined;
      if (sessionId) {
        const sessionData = await storage.getSessionWithUser(sessionId);
        if (sessionData) {
          logUserId = sessionData.user.id;
          logUserName = sessionData.user.username;
        }
        await storage.deleteSession(sessionId);
        res.clearCookie('session_id');
      }

      logAudit(req, { category: 'AUTHENTICATION', action: 'LOGOUT', userId: logUserId, userName: logUserName, details: { method: 'LOCAL' } });
      res.json({ success: true });
    } catch (error) {
      console.error("Logout error:", error);
      res.status(500).json({ error: "Logout failed" });
    }
  });

  // Local Authentication Login
  app.post("/api/auth/login", async (req, res) => {
    try {
      const { username, password } = req.body;
      
      if (!username || !password) {
        return res.status(400).json({ error: "Username and password are required" });
      }

      // Check auth mode
      const authModeConfig = await storage.getSystemConfig("auth_mode");
      const authMode = authModeConfig?.value || "LOCAL";
      
      if (authMode === "ERP") {
        logAudit(req, { category: 'AUTHENTICATION', action: 'LOCAL_LOGIN_FAILED', status: 'FAILURE', details: { reason: 'Local login disabled (SSO-only mode)', username } });
        return res.status(403).json({ 
          error: "Local login is disabled. Please use SSO to sign in." 
        });
      }

      // Find user by username or email
      const user = await storage.getUserByUsername(username) || 
                   await storage.getUserByEmail(username);
      
      if (!user) {
        logAudit(req, { category: 'AUTHENTICATION', action: 'LOCAL_LOGIN_FAILED', status: 'FAILURE', details: { reason: 'User not found', username } });
        return res.status(401).json({ error: "Invalid username or password" });
      }

      if (!user.password) {
        logAudit(req, { category: 'AUTHENTICATION', action: 'LOCAL_LOGIN_FAILED', status: 'FAILURE', userId: user.id, userName: user.username, details: { reason: 'SSO-only account', username } });
        return res.status(401).json({ 
          error: "This account uses SSO authentication. Please sign in via your organization." 
        });
      }

      // Verify password
      const { verifyPassword } = await import('./sso');
      if (!verifyPassword(password, user.password)) {
        logAudit(req, { category: 'AUTHENTICATION', action: 'LOCAL_LOGIN_FAILED', status: 'FAILURE', userId: user.id, userName: user.username, details: { reason: 'Invalid password', username } });
        return res.status(401).json({ error: "Invalid username or password" });
      }

      if (user.status !== 'ACTIVE') {
        logAudit(req, { category: 'AUTHENTICATION', action: 'LOCAL_LOGIN_FAILED', status: 'FAILURE', userId: user.id, userName: user.username, details: { reason: 'Account inactive', username } });
        return res.status(403).json({ error: "Account is not active" });
      }

      // Create session
      const { generateSessionId } = await import('./sso');
      const sessionId = generateSessionId();
      const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000); // 24 hours
      
      await storage.createSession({
        id: sessionId,
        userId: user.id,
        expiresAt,
      });
      
      await storage.updateUserLastLogin(user.id);

      res.cookie('session_id', sessionId, {
        httpOnly: true,
        sameSite: 'none',
        secure: true,
        maxAge: 24 * 60 * 60 * 1000, // 24 hours
      });

      logAudit(req, { category: 'AUTHENTICATION', action: 'LOCAL_LOGIN_SUCCESS', userId: user.id, userName: user.username, details: { role: user.role, category: user.category } });

      res.json({
        success: true,
        user: {
          id: user.id,
          username: user.username,
          name: user.name,
          email: user.email,
          role: user.role,
          category: user.category,
          isLocalUser: !user.erpIntegrationId && !!user.password,
        },
        sessionId,
      });
    } catch (error) {
      console.error("Login error:", error);
      res.status(500).json({ error: "Login failed" });
    }
  });

  // ERP Library User Provisioning APIs
  // These endpoints allow ERP systems to pre-provision library staff users

  // Create a library staff user (Admin or Librarian)
  app.post("/api/erp/library-users", async (req, res) => {
    try {
      const { appId, externalId, name, email, role, department } = req.body;
      const secretKey = req.headers['x-secret-key'] as string;
      
      if (!appId || !externalId || !name || !email || !role) {
        return res.status(400).json({ 
          error: "Required fields: appId, externalId, name, email, role (LIBRARY_ADMIN or LIBRARIAN)" 
        });
      }

      if (!secretKey) {
        return res.status(401).json({ error: "X-Secret-Key header required" });
      }

      const normalizedRole = role.toUpperCase();
      if (normalizedRole !== 'LIBRARY_ADMIN' && normalizedRole !== 'LIBRARIAN') {
        return res.status(400).json({ 
          error: "Role must be LIBRARY_ADMIN or LIBRARIAN" 
        });
      }

      const integration = await storage.getErpIntegrationByAppId(appId);
      if (!integration) {
        return res.status(404).json({ error: "ERP integration not found with this App ID" });
      }

      const { verifySecretKey } = await import('./sso');
      
      if (!verifySecretKey(secretKey, integration.secretHash, integration.secretSalt)) {
        return res.status(401).json({ error: "Invalid secret key" });
      }

      // Check if user already exists
      let user = await storage.getUserByExternalId(externalId, integration.id);
      
      if (user) {
        // Update existing user
        await storage.updateUser(user.id, {
          name,
          email,
          role: normalizedRole === 'LIBRARY_ADMIN' ? 'ADMIN' : 'LIBRARIAN',
          department: department || null,
        });
        user = await storage.getUser(user.id);
        return res.json({ 
          message: "Library user updated successfully",
          user: {
            id: user!.id,
            externalId: user!.externalId,
            name: user!.name,
            email: user!.email,
            role: user!.role,
            category: user!.category,
            status: user!.status,
          }
        });
      }

      // Create new library staff user
      const username = `${externalId}_${integration.id}`;
      const libraryRole = normalizedRole === 'LIBRARY_ADMIN' ? 'ADMIN' : 'LIBRARIAN';
      
      const newUser = await storage.createUser({
        username,
        email,
        name,
        category: 'STAFF',
        role: libraryRole,
        status: 'ACTIVE',
        department: department || null,
        employeeId: externalId,
        studentId: null,
        externalId,
        erpIntegrationId: integration.id,
      });

      logAudit(req, { category: 'ERP_INTEGRATION', action: 'ERP_USER_PROVISIONED', targetType: 'user', targetId: String(newUser.id), details: { externalId, name, email, role: libraryRole, appId } });
      res.status(201).json({ 
        message: "Library user created successfully",
        user: {
          id: newUser.id,
          externalId: newUser.externalId,
          name: newUser.name,
          email: newUser.email,
          role: newUser.role,
          category: newUser.category,
          status: newUser.status,
        }
      });
    } catch (error) {
      logAudit(req, { category: 'ERP_INTEGRATION', action: 'ERP_USER_PROVISION_FAILED', status: 'FAILURE', errorMessage: error instanceof Error ? error.message : 'Unknown error' });
      console.error("Library user creation error:", error);
      res.status(500).json({ error: "Failed to create library user" });
    }
  });

  // List library staff users for an ERP integration
  app.get("/api/erp/library-users", async (req, res) => {
    try {
      const appId = req.query.appId as string;
      const secretKey = req.headers['x-secret-key'] as string;
      
      if (!appId) {
        return res.status(400).json({ error: "appId query parameter required" });
      }

      if (!secretKey) {
        return res.status(401).json({ error: "X-Secret-Key header required" });
      }

      const integration = await storage.getErpIntegrationByAppId(appId);
      if (!integration) {
        return res.status(404).json({ error: "ERP integration not found with this App ID" });
      }

      const { verifySecretKey } = await import('./sso');
      
      if (!verifySecretKey(secretKey, integration.secretHash, integration.secretSalt)) {
        return res.status(401).json({ error: "Invalid secret key" });
      }

      const users = await storage.getUsersByErpIntegration(integration.id);
      const staffUsers = users.filter(u => u.category === 'STAFF');

      res.json({ 
        integrationId: integration.id,
        integrationName: integration.name,
        users: staffUsers.map(u => ({
          id: u.id,
          externalId: u.externalId,
          name: u.name,
          email: u.email,
          role: u.role,
          status: u.status,
          department: u.department,
          joinedDate: u.joinedDate,
        }))
      });
    } catch (error) {
      console.error("Library users list error:", error);
      res.status(500).json({ error: "Failed to list library users" });
    }
  });

  // Remove a library staff user
  app.delete("/api/erp/library-users/:externalId", async (req, res) => {
    try {
      const { externalId } = req.params;
      const appId = req.query.appId as string;
      const secretKey = req.headers['x-secret-key'] as string;
      
      if (!appId) {
        return res.status(400).json({ error: "appId query parameter required" });
      }

      if (!secretKey) {
        return res.status(401).json({ error: "X-Secret-Key header required" });
      }

      const integration = await storage.getErpIntegrationByAppId(appId);
      if (!integration) {
        return res.status(404).json({ error: "ERP integration not found with this App ID" });
      }

      const { verifySecretKey } = await import('./sso');
      
      if (!verifySecretKey(secretKey, integration.secretHash, integration.secretSalt)) {
        return res.status(401).json({ error: "Invalid secret key" });
      }

      const user = await storage.getUserByExternalId(externalId, integration.id);
      if (!user) {
        return res.status(404).json({ error: "Library user not found" });
      }

      if (user.category !== 'STAFF') {
        return res.status(400).json({ error: "Can only remove library staff users via this endpoint" });
      }

      // Soft delete - set status to INACTIVE
      await storage.updateUser(user.id, { status: 'INACTIVE' });

      logAudit(req, { category: 'ERP_INTEGRATION', action: 'ERP_USER_DEACTIVATED', targetType: 'user', targetId: String(user.id), details: { externalId, name: user.name, appId } });
      res.json({ 
        message: "Library user deactivated successfully",
        user: {
          id: user.id,
          externalId: user.externalId,
          name: user.name,
          status: 'INACTIVE',
        }
      });
    } catch (error) {
      console.error("Library user removal error:", error);
      res.status(500).json({ error: "Failed to remove library user" });
    }
  });

  app.patch("/api/erp/library-users/:externalId/status", async (req, res) => {
    try {
      const { externalId } = req.params;
      const appId = req.query.appId as string;
      const secretKey = req.headers['x-secret-key'] as string;
      const { status } = req.body;

      if (!appId) {
        return res.status(400).json({ error: "appId query parameter required" });
      }
      if (!secretKey) {
        return res.status(401).json({ error: "X-Secret-Key header required" });
      }
      if (!status || !['ACTIVE', 'INACTIVE'].includes(status)) {
        return res.status(400).json({ error: "status must be 'ACTIVE' or 'INACTIVE'" });
      }

      const integration = await storage.getErpIntegrationByAppId(appId);
      if (!integration) {
        return res.status(404).json({ error: "ERP integration not found with this App ID" });
      }

      const { verifySecretKey } = await import('./sso');
      if (!verifySecretKey(secretKey, integration.secretHash, integration.secretSalt)) {
        return res.status(401).json({ error: "Invalid secret key" });
      }

      const user = await storage.getUserByExternalId(externalId, integration.id);
      if (!user) {
        return res.status(404).json({ error: "User not found with this external ID" });
      }

      if (user.status === status) {
        return res.json({
          message: `User is already ${status}`,
          user: { id: user.id, externalId: user.externalId, name: user.name, role: user.role, category: user.category, status: user.status },
        });
      }

      await storage.updateUser(user.id, { status });

      const action = status === 'INACTIVE' ? 'ERP_USER_DEACTIVATED' : 'ERP_USER_REACTIVATED';
      logAudit(req, { category: 'ERP_INTEGRATION', action, targetType: 'user', targetId: String(user.id), details: { externalId, name: user.name, role: user.role, category: user.category, previousStatus: user.status, newStatus: status, appId } });

      res.json({
        message: `User status updated to ${status}`,
        user: { id: user.id, externalId: user.externalId, name: user.name, role: user.role, category: user.category, status },
      });
    } catch (error) {
      console.error("User status update error:", error);
      res.status(500).json({ error: "Failed to update user status" });
    }
  });

  // ===== ERP Lookup API =====
  // Fetch student/faculty details from ERP on demand

  // Configure ERP authentication settings (requires admin session)
  app.put("/api/erp-integrations/:id/auth-config", async (req, res) => {
    try {
      const sessionId = getSessionId(req);
      if (!sessionId) {
        return res.status(401).json({ error: "Authentication required" });
      }
      const session = await storage.getSession(sessionId);
      if (!session) {
        return res.status(401).json({ error: "Invalid session" });
      }
      const user = await storage.getUser(session.userId);
      if (!user || (user.role !== 'ADMIN' && user.role !== 'LIBRARIAN')) {
        return res.status(403).json({ error: "Admin or Librarian access required" });
      }

      const id = parseInt(req.params.id);
      const { authLoginUrl, authClientSecret, authTokenTtlSeconds } = req.body;

      const integration = await storage.getErpIntegration(id);
      if (!integration) {
        return res.status(404).json({ error: "ERP integration not found" });
      }

      const updateData: Record<string, any> = {};
      if (authLoginUrl !== undefined && authLoginUrl !== null) {
        updateData.authLoginUrl = authLoginUrl;
      }
      if (authClientSecret !== undefined && authClientSecret !== null && authClientSecret !== '') {
        updateData.authClientSecret = authClientSecret;
      }
      if (authTokenTtlSeconds !== undefined && authTokenTtlSeconds !== null) {
        updateData.authTokenTtlSeconds = authTokenTtlSeconds > 0 ? authTokenTtlSeconds : 3600;
      }

      const updated = await storage.updateErpIntegration(id, updateData);

      res.json({ 
        success: true, 
        message: "Authentication configuration updated",
        authLoginUrl: updated?.authLoginUrl,
        authTokenTtlSeconds: updated?.authTokenTtlSeconds,
        hasApiSecret: !!updated?.authClientSecret,
      });
    } catch (error) {
      console.error("Auth config update error:", error);
      res.status(500).json({ error: "Failed to update authentication configuration" });
    }
  });

  // Test ERP connection and authentication (requires admin session)
  app.post("/api/erp-integrations/:id/test-connection", async (req, res) => {
    try {
      const sessionId = getSessionId(req);
      if (!sessionId) {
        return res.status(401).json({ error: "Authentication required" });
      }
      const session = await storage.getSession(sessionId);
      if (!session) {
        return res.status(401).json({ error: "Invalid session" });
      }
      const user = await storage.getUser(session.userId);
      if (!user || (user.role !== 'ADMIN' && user.role !== 'LIBRARIAN')) {
        return res.status(403).json({ error: "Admin or Librarian access required" });
      }

      const id = parseInt(req.params.id);
      
      const { getERPClient } = await import('./erp-client');
      const client = await getERPClient(id);
      const result = await client.testConnection();

      res.json(result);
    } catch (error) {
      console.error("ERP connection test error:", error);
      res.status(500).json({ 
        success: false, 
        message: error instanceof Error ? error.message : "Connection test failed" 
      });
    }
  });

  // Fetch user details from ERP (requires admin session)
  app.get("/api/erp-integrations/:id/lookup/:userType/:identifier", async (req, res) => {
    try {
      const sessionId = getSessionId(req);
      if (!sessionId) {
        return res.status(401).json({ error: "Authentication required" });
      }
      const session = await storage.getSession(sessionId);
      if (!session) {
        return res.status(401).json({ error: "Invalid session" });
      }
      const user = await storage.getUser(session.userId);
      if (!user || (user.role !== 'ADMIN' && user.role !== 'LIBRARIAN')) {
        return res.status(403).json({ error: "Admin or Librarian access required" });
      }

      const id = parseInt(req.params.id);
      const userType = req.params.userType.toUpperCase() as 'STUDENT' | 'FACULTY';
      const identifier = req.params.identifier;

      if (!['STUDENT', 'FACULTY'].includes(userType)) {
        return res.status(400).json({ error: "userType must be STUDENT or FACULTY" });
      }

      const { getERPClient } = await import('./erp-client');
      const client = await getERPClient(id);

      // Find configured endpoint for this user type
      const endpointType = userType === 'STUDENT' ? 'SINGLE_STUDENT' : 'LIBRARY_EMPLOYEES';
      const endpoints = await storage.getErpPullEndpointsByIntegration(id);
      const endpoint = endpoints.find(e => e.endpointType === endpointType && e.isActive);

      const userDetails = await client.fetchUserDetails(userType, identifier, endpoint);

      if (!userDetails) {
        return res.status(404).json({ error: `${userType} not found in ERP system` });
      }

      res.json({
        success: true,
        userType,
        identifier,
        details: userDetails,
      });
    } catch (error) {
      console.error("ERP user lookup error:", error);
      res.status(500).json({ 
        error: error instanceof Error ? error.message : "Failed to fetch user details from ERP" 
      });
    }
  });

  // Verify user exists in ERP (for circulation/fine verification - requires secret key)
  app.post("/api/erp/verify-user", async (req, res) => {
    try {
      const { appId, userType, identifier } = req.body;
      const secretKey = req.headers['x-secret-key'] as string;

      if (!appId || !userType || !identifier) {
        return res.status(400).json({ error: "Required fields: appId, userType, identifier" });
      }

      if (!secretKey) {
        return res.status(401).json({ error: "X-Secret-Key header required" });
      }

      const integration = await storage.getErpIntegrationByAppId(appId);
      if (!integration) {
        return res.status(404).json({ error: "ERP integration not found" });
      }

      // Verify secret key
      const { verifySecretKey } = await import('./sso');
      if (!verifySecretKey(secretKey, integration.secretHash, integration.secretSalt)) {
        return res.status(401).json({ error: "Invalid secret key" });
      }

      const { ERPClient } = await import('./erp-client');
      const client = new ERPClient(integration);

      const type = userType.toUpperCase() as 'STUDENT' | 'FACULTY';
      const userDetails = await client.fetchUserDetails(type, identifier);

      if (!userDetails) {
        return res.json({ 
          verified: false, 
          message: `${userType} not found in ERP system`,
        });
      }

      res.json({
        verified: true,
        user: {
          registrationNumber: userDetails.registrationNumber,
          name: userDetails.name,
          email: userDetails.email,
          program: userDetails.programName,
          batch: userDetails.batchName,
          session: userDetails.session,
          department: userDetails.department,
          userType: userDetails.userType,
        },
      });
    } catch (error) {
      console.error("ERP user verification error:", error);
      res.status(500).json({ 
        error: error instanceof Error ? error.message : "Verification failed" 
      });
    }
  });

  // ERP Catalog API: Get search attribute types and values
  app.get("/api/erp/catalog/search-attributes", async (req, res) => {
    try {
      const appId = req.query.appId as string;
      const secretKey = req.headers['x-secret-key'] as string;

      if (!appId) {
        return res.status(400).json({ error: "Query parameter 'appId' is required" });
      }
      if (!secretKey) {
        return res.status(401).json({ error: "X-Secret-Key header required" });
      }

      const integration = await storage.getErpIntegrationByAppId(appId);
      if (!integration) {
        return res.status(404).json({ error: "ERP integration not found" });
      }

      const { verifySecretKey } = await import('./sso');
      if (!verifySecretKey(secretKey, integration.secretHash, integration.secretSalt)) {
        return res.status(401).json({ error: "Invalid secret key" });
      }

      const types = await storage.getActiveSearchAttributeTypes();
      const typesWithValues = await Promise.all(
        types.map(async (type) => {
          const values = await storage.getSearchAttributeValuesByType(type.id);
          const activeValues = values.filter(v => v.isActive);
          return {
            id: type.id,
            name: type.name,
            description: type.description,
            values: activeValues.map(v => ({
              id: v.id,
              value: v.value,
            })),
          };
        })
      );

      res.json({
        searchAttributes: typesWithValues,
      });
    } catch (error) {
      console.error("ERP catalog search attributes error:", error);
      res.status(500).json({ error: "Failed to fetch search attributes" });
    }
  });

  // ERP Catalog API: Search books by attributes
  app.get("/api/erp/catalog/search", async (req, res) => {
    try {
      const appId = req.query.appId as string;
      const secretKey = req.headers['x-secret-key'] as string;

      if (!appId) {
        return res.status(400).json({ error: "Query parameter 'appId' is required" });
      }
      if (!secretKey) {
        return res.status(401).json({ error: "X-Secret-Key header required" });
      }

      const integration = await storage.getErpIntegrationByAppId(appId);
      if (!integration) {
        return res.status(404).json({ error: "ERP integration not found" });
      }

      const { verifySecretKey } = await import('./sso');
      if (!verifySecretKey(secretKey, integration.secretHash, integration.secretSalt)) {
        return res.status(401).json({ error: "Invalid secret key" });
      }

      const attributeValueIds = req.query.attributeValueIds
        ? String(req.query.attributeValueIds).split(',').map(Number).filter(n => !isNaN(n))
        : [];
      const searchQuery = req.query.q as string | undefined;

      if (attributeValueIds.length === 0 && !searchQuery) {
        return res.status(400).json({
          error: "At least one search filter is required. Provide 'attributeValueIds' and/or 'q' (text search) query parameters.",
        });
      }

      const limitConfig = await storage.getSystemConfig("erp_catalog_limit");
      const maxResults = limitConfig ? parseInt(limitConfig.value, 10) : 50;

      const result = await storage.searchCatalogByAttributes({
        attributeValueIds,
        searchQuery,
        limit: maxResults,
      });

      if (result.limitExceeded) {
        return res.status(200).json({
          success: false,
          message: `Your search returned ${result.totalCount} results which exceeds the maximum of ${maxResults}. Please refine your search by selecting more specific filters.`,
          totalCount: result.totalCount,
          maxAllowed: maxResults,
          books: [],
        });
      }

      res.json({
        success: true,
        totalCount: result.totalCount,
        maxAllowed: maxResults,
        books: result.books.map(book => ({
          id: book.id,
          isbn: book.isbn,
          title: book.title,
          author: book.author,
          publisher: book.publisher,
          publishedYear: book.publishedYear,
          category: book.category,
          format: book.format,
          status: book.status,
          coverUrl: book.coverUrl,
          shelfLocation: book.shelfLocation,
        })),
      });
    } catch (error) {
      console.error("ERP catalog search error:", error);
      res.status(500).json({ error: "Failed to search catalog" });
    }
  });

  // ERP Digital Resources API: Get available search attributes for digital resources
  app.get("/api/erp/digital-resources/search-attributes", async (req, res) => {
    try {
      const appId = req.query.appId as string;
      const secretKey = req.headers['x-secret-key'] as string;

      if (!appId) {
        return res.status(400).json({ error: "Query parameter 'appId' is required" });
      }
      if (!secretKey) {
        return res.status(401).json({ error: "X-Secret-Key header required" });
      }

      const integration = await storage.getErpIntegrationByAppId(appId);
      if (!integration) {
        return res.status(404).json({ error: "ERP integration not found" });
      }

      const { verifySecretKey } = await import('./sso');
      if (!verifySecretKey(secretKey, integration.secretHash, integration.secretSalt)) {
        return res.status(401).json({ error: "Invalid secret key" });
      }

      const types = await storage.getActiveSearchAttributeTypes();
      const typesWithValues = await Promise.all(
        types.map(async (type) => {
          const values = await storage.getSearchAttributeValuesByType(type.id);
          const activeValues = values.filter(v => v.isActive);
          return {
            id: type.id,
            name: type.name,
            description: type.description,
            values: activeValues.map(v => ({
              id: v.id,
              value: v.value,
            })),
          };
        })
      );

      res.json({
        searchAttributes: typesWithValues,
      });
    } catch (error) {
      console.error("ERP digital resources search attributes error:", error);
      res.status(500).json({ error: "Failed to fetch search attributes" });
    }
  });

  // ERP Digital Resources API: Search digital resources by attributes
  app.get("/api/erp/digital-resources/search", async (req, res) => {
    try {
      const appId = req.query.appId as string;
      const secretKey = req.headers['x-secret-key'] as string;

      if (!appId) {
        return res.status(400).json({ error: "Query parameter 'appId' is required" });
      }
      if (!secretKey) {
        return res.status(401).json({ error: "X-Secret-Key header required" });
      }

      const integration = await storage.getErpIntegrationByAppId(appId);
      if (!integration) {
        return res.status(404).json({ error: "ERP integration not found" });
      }

      const { verifySecretKey } = await import('./sso');
      if (!verifySecretKey(secretKey, integration.secretHash, integration.secretSalt)) {
        return res.status(401).json({ error: "Invalid secret key" });
      }

      const attributeValueIds = req.query.attributeValueIds
        ? String(req.query.attributeValueIds).split(',').map(Number).filter(n => !isNaN(n))
        : [];
      const searchQuery = req.query.q as string | undefined;

      if (attributeValueIds.length === 0 && !searchQuery) {
        return res.status(400).json({
          error: "At least one search filter is required. Provide 'attributeValueIds' and/or 'q' (text search) query parameters.",
        });
      }

      const limitConfig = await storage.getSystemConfig("erp_catalog_limit");
      const maxResults = limitConfig ? parseInt(limitConfig.value, 10) : 50;

      const result = await storage.searchDigitalResourcesByAttributes({
        attributeValueIds,
        searchQuery,
        limit: maxResults,
      });

      if (result.limitExceeded) {
        return res.status(200).json({
          success: false,
          message: `Your search returned ${result.totalCount} results which exceeds the maximum of ${maxResults}. Please refine your search by selecting more specific filters.`,
          totalCount: result.totalCount,
          maxAllowed: maxResults,
          resources: [],
        });
      }

      const baseUrl = `${req.protocol}://${req.get('host')}`;

      res.json({
        success: true,
        totalCount: result.totalCount,
        maxAllowed: maxResults,
        resources: result.resources.map(r => ({
          id: r.id,
          title: r.title,
          shortDescription: r.shortDescription,
          resourceType: r.resourceType,
          category: r.category,
          author: r.author,
          department: r.department,
          subject: r.subject,
          language: r.language,
          difficulty: r.difficulty,
          thumbnailUrl: r.thumbnailUrl,
          allowDownload: r.allowDownload,
          allowPreview: r.allowPreview,
          publishDate: r.publishDate,
          accessType: r.fileUrl ? 'DOWNLOAD' : r.externalUrl ? 'EXTERNAL_LINK' : 'NONE',
          downloadUrl: r.allowDownload
            ? `${baseUrl}/api/erp/digital-resources/${r.id}/download`
            : null,
        })),
      });
    } catch (error) {
      console.error("ERP digital resources search error:", error);
      res.status(500).json({ error: "Failed to search digital resources" });
    }
  });

  // ERP Digital Resources API: Download the file or get the external link for a resource
  app.get("/api/erp/digital-resources/:id/download", async (req, res) => {
    try {
      const appId = req.query.appId as string;
      const secretKey = req.headers['x-secret-key'] as string;

      if (!appId) {
        return res.status(400).json({ error: "Query parameter 'appId' is required" });
      }
      if (!secretKey) {
        return res.status(401).json({ error: "X-Secret-Key header required" });
      }

      const integration = await storage.getErpIntegrationByAppId(appId);
      if (!integration) {
        return res.status(404).json({ error: "ERP integration not found" });
      }

      const { verifySecretKey } = await import('./sso');
      if (!verifySecretKey(secretKey, integration.secretHash, integration.secretSalt)) {
        return res.status(401).json({ error: "Invalid secret key" });
      }

      const id = parseInt(req.params.id);
      if (isNaN(id)) {
        return res.status(400).json({ error: "Invalid resource id" });
      }

      const resource = await storage.getDigitalResource(id);
      if (!resource) {
        return res.status(404).json({ error: "Digital resource not found" });
      }
      if (resource.status !== 'PUBLISHED' || resource.visibility !== 'INSTITUTION') {
        return res.status(403).json({ error: "This resource is not available via the external API" });
      }
      if (!resource.allowDownload) {
        return res.status(403).json({ error: "Downloads are disabled for this resource" });
      }
      if (!resource.fileUrl && !resource.externalUrl) {
        return res.status(404).json({ error: "This resource has no downloadable file or external link" });
      }

      await storage.incrementDigitalResourceDownloadCount(id);

      if (resource.fileUrl) {
        const baseUrl = `${req.protocol}://${req.get('host')}`;
        return res.json({
          accessType: 'DOWNLOAD',
          fileUrl: `${baseUrl}${resource.fileUrl}`,
          fileName: resource.fileName,
          fileSizeBytes: resource.fileSizeBytes,
        });
      }

      res.json({
        accessType: 'EXTERNAL_LINK',
        externalUrl: resource.externalUrl,
      });
    } catch (error) {
      console.error("ERP digital resources download error:", error);
      res.status(500).json({ error: "Failed to process download request" });
    }
  });

  app.get("/api/erp/transactions", async (req, res) => {
    try {
      const appId = req.query.appId as string;
      const secretKey = req.headers['x-secret-key'] as string;
      const externalId = req.query.externalId as string;
      const status = req.query.status as string;

      if (!appId) {
        return res.status(400).json({ error: "appId query parameter is required" });
      }
      if (!secretKey) {
        return res.status(401).json({ error: "X-Secret-Key header is required" });
      }

      const integration = await storage.getErpIntegrationByAppId(appId);
      if (!integration) {
        return res.status(404).json({ error: "ERP integration not found" });
      }
      if (!integration.isActive) {
        return res.status(403).json({ error: "ERP integration is disabled" });
      }

      const { verifySecretKey } = await import('./sso');
      if (!verifySecretKey(secretKey, integration.secretHash, integration.secretSalt)) {
        return res.status(401).json({ error: "Invalid secret key" });
      }

      let userFilter: number | undefined;
      if (externalId) {
        const user = await storage.getUserByExternalId(externalId, integration.id);
        if (!user) {
          return res.json({ success: true, transactions: [] });
        }
        userFilter = user.id;
      }

      const allCirculation = userFilter
        ? await storage.getCirculationByUser(userFilter)
        : await storage.getAllCirculation();

      let filtered = allCirculation;
      if (status) {
        const statuses = status.toUpperCase().split(",");
        filtered = filtered.filter(c => statuses.includes(c.status));
      }

      const allBooks = await storage.getAllBooks();
      const allUsers = await storage.getAllUsers();

      const transactions = filtered.map(c => {
        const book = allBooks.find(b => b.id === c.bookId);
        const user = allUsers.find(u => u.id === c.userId);
        return {
          transactionId: c.id,
          status: c.status,
          member: user ? {
            memberId: user.studentId || user.employeeId || user.externalId || String(user.id),
            name: user.name,
            email: user.email,
            role: user.role,
          } : null,
          book: book ? {
            bookId: book.id,
            isbn: book.isbn,
            title: book.title,
            author: book.author,
            publisher: book.publisher,
            category: book.category,
          } : null,
          issueDate: c.checkoutDate,
          dueDate: c.dueDate,
          returnDate: c.returnDate,
          fineAmount: c.fineAmount,
          fineStatus: c.fineStatus,
          renewalCount: c.renewalCount,
        };
      });

      res.json({
        success: true,
        totalCount: transactions.length,
        transactions,
      });
    } catch (error) {
      console.error("ERP transactions error:", error);
      res.status(500).json({ error: "Failed to fetch transactions" });
    }
  });

  // SSO Test Endpoints (for development/testing only)
  app.post("/api/sso/test/generate-token", async (req, res) => {
    try {
      const { appId, secretKey, userId, userType, role, name, email, department } = req.body;
      
      if (!appId || !secretKey || !userId || !userType || !name || !email) {
        return res.status(400).json({ 
          error: "Required fields: appId, secretKey, userId, userType, name, email" 
        });
      }

      const integration = await storage.getErpIntegrationByAppId(appId);
      if (!integration) {
        return res.status(404).json({ error: "ERP integration not found with this App ID" });
      }

      const { verifySecretKey, generateSSOToken } = await import('./sso');
      
      if (!verifySecretKey(secretKey, integration.secretHash, integration.secretSalt)) {
        return res.status(401).json({ error: "Invalid secret key" });
      }

      const token = generateSSOToken({
        appId,
        userId,
        userType,
        role,
        name,
        email,
        department
      }, secretKey);

      const callbackUrl = `${req.protocol}://${req.get('host')}/api/sso/callback?token=${token}`;

      res.json({ 
        token,
        callbackUrl,
        expiresIn: 300,
        instructions: {
          method: "GET (browser redirect)",
          url: callbackUrl,
          note: "The ERP redirects the user's browser to this URL. No headers needed — the server verifies the token signature using the stored shared secret."
        }
      });
    } catch (error) {
      console.error("Token generation error:", error);
      res.status(500).json({ error: "Failed to generate token" });
    }
  });

  app.post("/api/sso/test/simulate-login", async (req, res) => {
    try {
      const { appId, secretKey, userId, userType, role, name, email, department } = req.body;
      
      if (!appId || !secretKey || !userId || !userType || !name || !email) {
        return res.status(400).json({ 
          error: "Required fields: appId, secretKey, userId, userType, name, email" 
        });
      }

      const integration = await storage.getErpIntegrationByAppId(appId);
      if (!integration) {
        return res.status(404).json({ error: "ERP integration not found with this App ID" });
      }

      const { 
        verifySecretKey, 
        generateSSOToken, 
        decodeToken, 
        verifyTokenSignature,
        mapERPUserToLibraryUser,
        generateSessionId
      } = await import('./sso');
      
      if (!verifySecretKey(secretKey, integration.secretHash, integration.secretSalt)) {
        return res.status(401).json({ error: "Invalid secret key" });
      }

      const token = generateSSOToken({
        appId,
        userId,
        userType,
        role,
        name,
        email,
        department
      }, secretKey);

      const payload = decodeToken(token)!;
      const signatureValid = verifyTokenSignature(payload, secretKey);
      
      if (!signatureValid) {
        return res.status(500).json({ error: "Token signature verification failed" });
      }

      const mappingResult = mapERPUserToLibraryUser(payload);
      
      if (!mappingResult.success || !mappingResult.user) {
        return res.status(403).json({ 
          error: "Access denied", 
          details: mappingResult.error 
        });
      }
      
      const mappedUser = mappingResult.user;
      
      let user = await storage.getUserByExternalId(mappedUser.externalId, integration.id);
      let userCreated = false;
      let preProvisioningRequired = false;
      
      if (!user) {
        // Staff users (Library Admin, Librarian) must be pre-provisioned via API
        if (mappedUser.category === 'STAFF') {
          preProvisioningRequired = true;
        } else {
          // Patrons (Students, Faculty) can be auto-provisioned on first login
          const username = `${mappedUser.externalId}_${integration.id}`;
          user = await storage.createUser({
            username,
            email: mappedUser.email,
            name: mappedUser.name,
            category: mappedUser.category,
            role: mappedUser.role,
            status: 'ACTIVE',
            department: mappedUser.department || null,
            employeeId: mappedUser.employeeId || null,
            studentId: mappedUser.studentId || null,
            externalId: mappedUser.externalId,
            erpIntegrationId: integration.id,
          });
          userCreated = true;
        }
      } else if (mappedUser.category === 'STAFF' && user.status !== 'ACTIVE') {
        return res.status(403).json({ 
          error: "Access denied", 
          details: "Your library staff account has been deactivated."
        });
      }

      if (preProvisioningRequired) {
        return res.status(403).json({ 
          success: false,
          error: "Access denied - Pre-provisioning required",
          details: "Library staff users must be pre-provisioned via POST /api/erp/library-users before they can log in.",
          preProvisioningRequired: true,
          tokenDetails: {
            token,
            payload,
            signatureValid,
          },
          roleMapping: {
            erpUserType: payload.userType,
            erpRole: payload.role,
            libraryCategory: mappedUser.category,
            libraryRole: mappedUser.role,
          }
        });
      }

      await storage.updateUserLastLogin(user!.id);

      const sessionId = generateSessionId();
      const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000);
      
      const session = await storage.createSession({
        id: sessionId,
        userId: user!.id,
        erpIntegrationId: integration.id,
        expiresAt,
        ipAddress: req.ip || null,
        userAgent: req.headers['user-agent'] || null,
      });

      res.cookie('session_id', sessionId, {
        httpOnly: true,
        sameSite: 'none',
        secure: true,
        maxAge: 24 * 60 * 60 * 1000,
        path: '/'
      });

      const { password, ...safeUser } = user!;
      
      res.json({
        success: true,
        userCreated,
        user: safeUser,
        session: {
          id: session.id,
          expiresAt: session.expiresAt
        },
        tokenDetails: {
          token,
          payload: {
            appId: payload.appId,
            userId: payload.userId,
            userType: payload.userType,
            role: payload.role,
            name: payload.name,
            email: payload.email,
            timestamp: payload.timestamp
          },
          signatureValid,
          mappedRole: mappedUser.role,
          mappedCategory: mappedUser.category
        }
      });
    } catch (error) {
      console.error("Simulate login error:", error);
      res.status(500).json({ error: "Simulation failed" });
    }
  });

  // ===== ERP Integration API =====
  app.get("/api/erp-integrations", async (req, res) => {
    try {
      const integrations = await storage.getAllErpIntegrations();
      const sanitized = integrations.map(({ secretKey, secretHash, secretSalt, authClientSecret, cachedAuthToken, ...rest }) => ({
        ...rest,
        hasApiSecret: !!authClientSecret,
      }));
      res.json(sanitized);
    } catch (error) {
      console.error("Error fetching ERP integrations:", error);
      res.status(500).json({ error: "Failed to fetch ERP integrations" });
    }
  });

  app.get("/api/erp-integrations/:id", async (req, res) => {
    try {
      const id = parseInt(req.params.id);
      const integration = await storage.getErpIntegration(id);
      
      if (!integration) {
        return res.status(404).json({ error: "ERP integration not found" });
      }
      
      const { secretKey: _sk2, secretHash, secretSalt, authClientSecret, cachedAuthToken, ...sanitized } = integration;
      res.json({
        ...sanitized,
        hasApiSecret: !!authClientSecret,
      });
    } catch (error) {
      console.error("Error fetching ERP integration:", error);
      res.status(500).json({ error: "Failed to fetch ERP integration" });
    }
  });

  app.post("/api/erp-integrations", async (req, res) => {
    try {
      const createSchema = z.object({
        name: z.string().min(1, "Name is required"),
        erpType: z.string().min(1, "ERP type is required"),
        connectionMode: z.enum(['HOST', 'CLIENT', 'BIDIRECTIONAL']).default('BIDIRECTIONAL'),
        outboundBaseUrl: z.string().url().optional().nullable(),
        description: z.string().optional().nullable(),
        isActive: z.boolean().default(true),
      });
      
      const validated = createSchema.parse(req.body);
      
      const appId = generateAppId();
      const secretKey = generateSecretKey();
      const salt = generateSalt();
      const secretHash = hashSecret(secretKey, salt);
      
      const integration = await storage.createErpIntegration({
        ...validated,
        appId,
        secretKey,
        secretHash,
        secretSalt: salt,
      });
      
      const { secretKey: _sk, secretHash: _, secretSalt: __, ...sanitized } = integration;
      
      res.status(201).json({
        ...sanitized,
        credentials: {
          appId,
          secretKey,
          note: "IMPORTANT: This is the only time the secret key will be displayed. Please save it securely."
        }
      });
    } catch (error) {
      if (error instanceof z.ZodError) {
        return res.status(400).json({ error: fromZodError(error).toString() });
      }
      console.error("Error creating ERP integration:", error);
      res.status(500).json({ error: "Failed to create ERP integration" });
    }
  });

  app.patch("/api/erp-integrations/:id", async (req, res) => {
    try {
      const id = parseInt(req.params.id);
      const updateSchema = z.object({
        name: z.string().min(1).optional(),
        erpType: z.string().min(1).optional(),
        connectionMode: z.enum(['HOST', 'CLIENT', 'BIDIRECTIONAL']).optional(),
        outboundBaseUrl: z.string().url().optional().nullable(),
        description: z.string().optional().nullable(),
        isActive: z.boolean().optional(),
      });
      
      const validated = updateSchema.parse(req.body);
      const integration = await storage.updateErpIntegration(id, validated);
      
      if (!integration) {
        return res.status(404).json({ error: "ERP integration not found" });
      }
      
      const { secretKey: _sk3, secretHash: _sh, secretSalt: _ss, ...sanitized } = integration;
      res.json(sanitized);
    } catch (error) {
      if (error instanceof z.ZodError) {
        return res.status(400).json({ error: fromZodError(error).toString() });
      }
      console.error("Error updating ERP integration:", error);
      res.status(500).json({ error: "Failed to update ERP integration" });
    }
  });

  app.delete("/api/erp-integrations/:id", async (req, res) => {
    try {
      const id = parseInt(req.params.id);
      const integration = await storage.getErpIntegration(id);
      
      if (!integration) {
        return res.status(404).json({ error: "ERP integration not found" });
      }
      
      await storage.deleteErpIntegration(id);
      res.status(204).send();
    } catch (error) {
      console.error("Error deleting ERP integration:", error);
      res.status(500).json({ error: "Failed to delete ERP integration" });
    }
  });

  app.post("/api/erp-integrations/:id/rotate-secret", async (req, res) => {
    try {
      const id = parseInt(req.params.id);
      const integration = await storage.getErpIntegration(id);
      
      if (!integration) {
        return res.status(404).json({ error: "ERP integration not found" });
      }
      
      const newSecretKey = generateSecretKey();
      const newSalt = generateSalt();
      const newSecretHash = hashSecret(newSecretKey, newSalt);
      
      const updated = await storage.rotateErpSecret(id, newSecretKey, newSecretHash, newSalt);
      
      if (!updated) {
        return res.status(500).json({ error: "Failed to rotate secret" });
      }
      
      res.json({
        message: "Secret rotated successfully",
        credentials: {
          appId: updated.appId,
          secretKey: newSecretKey,
          rotatedAt: updated.secretLastRotatedAt,
          note: "IMPORTANT: This is the only time the new secret key will be displayed. Please save it securely."
        }
      });
    } catch (error) {
      console.error("Error rotating ERP secret:", error);
      res.status(500).json({ error: "Failed to rotate ERP secret" });
    }
  });

  // ===== ERP Whitelist API =====
  app.get("/api/erp-integrations/:id/whitelist", async (req, res) => {
    try {
      const integrationId = parseInt(req.params.id);
      const integration = await storage.getErpIntegration(integrationId);
      
      if (!integration) {
        return res.status(404).json({ error: "ERP integration not found" });
      }
      
      const whitelist = await storage.getWhitelistByIntegration(integrationId);
      res.json(whitelist);
    } catch (error) {
      console.error("Error fetching ERP whitelist:", error);
      res.status(500).json({ error: "Failed to fetch whitelist" });
    }
  });

  app.post("/api/erp-integrations/:id/whitelist", async (req, res) => {
    try {
      const integrationId = parseInt(req.params.id);
      const integration = await storage.getErpIntegration(integrationId);
      
      if (!integration) {
        return res.status(404).json({ error: "ERP integration not found" });
      }
      
      const count = await storage.countWhitelistByIntegration(integrationId);
      if (count >= MAX_WHITELIST_ENTRIES) {
        return res.status(400).json({ 
          error: `Maximum of ${MAX_WHITELIST_ENTRIES} URL patterns allowed per ERP integration` 
        });
      }
      
      const createSchema = z.object({
        urlPattern: z.string().min(1, "URL pattern is required"),
        description: z.string().optional().nullable(),
        isActive: z.boolean().default(true),
      });
      
      const validated = createSchema.parse(req.body);
      
      const whitelist = await storage.createErpWhitelist({
        ...validated,
        integrationId,
      });
      
      res.status(201).json(whitelist);
    } catch (error) {
      if (error instanceof z.ZodError) {
        return res.status(400).json({ error: fromZodError(error).toString() });
      }
      console.error("Error creating whitelist entry:", error);
      res.status(500).json({ error: "Failed to create whitelist entry" });
    }
  });

  app.patch("/api/erp-integrations/:integrationId/whitelist/:id", async (req, res) => {
    try {
      const id = parseInt(req.params.id);
      const integrationId = parseInt(req.params.integrationId);
      
      const whitelist = await storage.getErpWhitelist(id);
      if (!whitelist || whitelist.integrationId !== integrationId) {
        return res.status(404).json({ error: "Whitelist entry not found" });
      }
      
      const updateSchema = z.object({
        urlPattern: z.string().min(1).optional(),
        description: z.string().optional().nullable(),
        isActive: z.boolean().optional(),
      });
      
      const validated = updateSchema.parse(req.body);
      const updated = await storage.updateErpWhitelist(id, validated);
      
      res.json(updated);
    } catch (error) {
      if (error instanceof z.ZodError) {
        return res.status(400).json({ error: fromZodError(error).toString() });
      }
      console.error("Error updating whitelist entry:", error);
      res.status(500).json({ error: "Failed to update whitelist entry" });
    }
  });

  app.delete("/api/erp-integrations/:integrationId/whitelist/:id", async (req, res) => {
    try {
      const id = parseInt(req.params.id);
      const integrationId = parseInt(req.params.integrationId);
      
      const whitelist = await storage.getErpWhitelist(id);
      if (!whitelist || whitelist.integrationId !== integrationId) {
        return res.status(404).json({ error: "Whitelist entry not found" });
      }
      
      await storage.deleteErpWhitelist(id);
      res.status(204).send();
    } catch (error) {
      console.error("Error deleting whitelist entry:", error);
      res.status(500).json({ error: "Failed to delete whitelist entry" });
    }
  });

  // ===== ERP Pull Endpoints API =====
  app.get("/api/erp-integrations/:id/pull-endpoints", async (req, res) => {
    try {
      const integrationId = parseInt(req.params.id);
      const integration = await storage.getErpIntegration(integrationId);
      
      if (!integration) {
        return res.status(404).json({ error: "ERP integration not found" });
      }
      
      const endpoints = await storage.getErpPullEndpointsByIntegration(integrationId);
      res.json(endpoints);
    } catch (error) {
      console.error("Error fetching ERP pull endpoints:", error);
      res.status(500).json({ error: "Failed to fetch pull endpoints" });
    }
  });

  app.get("/api/erp-integrations/:integrationId/pull-endpoints/:id", async (req, res) => {
    try {
      const id = parseInt(req.params.id);
      const integrationId = parseInt(req.params.integrationId);
      
      const endpoint = await storage.getErpPullEndpoint(id);
      if (!endpoint || endpoint.integrationId !== integrationId) {
        return res.status(404).json({ error: "Pull endpoint not found" });
      }
      
      res.json(endpoint);
    } catch (error) {
      console.error("Error fetching pull endpoint:", error);
      res.status(500).json({ error: "Failed to fetch pull endpoint" });
    }
  });

  app.post("/api/erp-integrations/:id/pull-endpoints", async (req, res) => {
    try {
      const integrationId = parseInt(req.params.id);
      const integration = await storage.getErpIntegration(integrationId);
      
      if (!integration) {
        return res.status(404).json({ error: "ERP integration not found" });
      }
      
      const createSchema = z.object({
        name: z.string().min(1, "Name is required"),
        endpointType: z.enum(["ALL_STUDENTS", "SINGLE_STUDENT", "LIBRARY_EMPLOYEES", "PROGRAMS", "PROGRAM_DEPARTMENTS", "COURSES", "PROGRAM_COURSES"]),
        urlPath: z.string().min(1, "URL path is required"),
        httpMethod: z.enum(["GET", "POST", "PUT", "PATCH", "DELETE"]).default("GET"),
        requestHeaders: z.record(z.any()).optional().nullable(),
        requestBodyTemplate: z.record(z.any()).optional().nullable(),
        pathParameters: z.record(z.any()).optional().nullable(),
        queryParameters: z.record(z.any()).optional().nullable(),
        responseRootPath: z.string().optional().nullable(),
        paginationConfig: z.record(z.any()).optional().nullable(),
        isActive: z.boolean().default(true),
        description: z.string().optional().nullable(),
      });
      
      const validated = createSchema.parse(req.body);
      
      const endpoint = await storage.createErpPullEndpoint({
        ...validated,
        integrationId,
      });
      
      res.status(201).json(endpoint);
    } catch (error) {
      if (error instanceof z.ZodError) {
        return res.status(400).json({ error: fromZodError(error).toString() });
      }
      console.error("Error creating pull endpoint:", error);
      res.status(500).json({ error: "Failed to create pull endpoint" });
    }
  });

  app.patch("/api/erp-integrations/:integrationId/pull-endpoints/:id", async (req, res) => {
    try {
      const id = parseInt(req.params.id);
      const integrationId = parseInt(req.params.integrationId);
      
      const endpoint = await storage.getErpPullEndpoint(id);
      if (!endpoint || endpoint.integrationId !== integrationId) {
        return res.status(404).json({ error: "Pull endpoint not found" });
      }
      
      const updateSchema = z.object({
        name: z.string().min(1).optional(),
        endpointType: z.enum(["ALL_STUDENTS", "SINGLE_STUDENT", "LIBRARY_EMPLOYEES", "PROGRAMS", "PROGRAM_DEPARTMENTS", "COURSES", "PROGRAM_COURSES"]).optional(),
        urlPath: z.string().min(1).optional(),
        httpMethod: z.enum(["GET", "POST", "PUT", "PATCH", "DELETE"]).optional(),
        requestHeaders: z.record(z.any()).optional().nullable(),
        requestBodyTemplate: z.record(z.any()).optional().nullable(),
        pathParameters: z.record(z.any()).optional().nullable(),
        queryParameters: z.record(z.any()).optional().nullable(),
        responseRootPath: z.string().optional().nullable(),
        paginationConfig: z.record(z.any()).optional().nullable(),
        isActive: z.boolean().optional(),
        description: z.string().optional().nullable(),
      });
      
      const validated = updateSchema.parse(req.body);
      const updated = await storage.updateErpPullEndpoint(id, validated);
      
      res.json(updated);
    } catch (error) {
      if (error instanceof z.ZodError) {
        return res.status(400).json({ error: fromZodError(error).toString() });
      }
      console.error("Error updating pull endpoint:", error);
      res.status(500).json({ error: "Failed to update pull endpoint" });
    }
  });

  app.delete("/api/erp-integrations/:integrationId/pull-endpoints/:id", async (req, res) => {
    try {
      const id = parseInt(req.params.id);
      const integrationId = parseInt(req.params.integrationId);
      
      const endpoint = await storage.getErpPullEndpoint(id);
      if (!endpoint || endpoint.integrationId !== integrationId) {
        return res.status(404).json({ error: "Pull endpoint not found" });
      }
      
      // Delete associated field mappings first
      await storage.deleteErpFieldMappingsByEndpoint(id);
      await storage.deleteErpPullEndpoint(id);
      
      res.status(204).send();
    } catch (error) {
      console.error("Error deleting pull endpoint:", error);
      res.status(500).json({ error: "Failed to delete pull endpoint" });
    }
  });

  // ===== ERP Field Mappings API =====
  app.get("/api/erp-pull-endpoints/:id/field-mappings", async (req, res) => {
    try {
      const endpointId = parseInt(req.params.id);
      const endpoint = await storage.getErpPullEndpoint(endpointId);
      
      if (!endpoint) {
        return res.status(404).json({ error: "Pull endpoint not found" });
      }
      
      const mappings = await storage.getErpFieldMappingsByEndpoint(endpointId);
      res.json(mappings);
    } catch (error) {
      console.error("Error fetching field mappings:", error);
      res.status(500).json({ error: "Failed to fetch field mappings" });
    }
  });

  app.post("/api/erp-pull-endpoints/:id/field-mappings", async (req, res) => {
    try {
      const endpointId = parseInt(req.params.id);
      const endpoint = await storage.getErpPullEndpoint(endpointId);
      
      if (!endpoint) {
        return res.status(404).json({ error: "Pull endpoint not found" });
      }
      
      const createSchema = z.object({
        sourceField: z.string().min(1, "Source field is required"),
        targetField: z.string().min(1, "Target field is required"),
        targetTable: z.string().min(1, "Target table is required"),
        transformationType: z.string().optional().nullable(),
        transformationConfig: z.record(z.any()).optional().nullable(),
        isRequired: z.boolean().default(false),
        defaultValue: z.string().optional().nullable(),
        description: z.string().optional().nullable(),
        sortOrder: z.number().int().default(0),
      });
      
      const validated = createSchema.parse(req.body);
      
      const mapping = await storage.createErpFieldMapping({
        ...validated,
        endpointId,
      });
      
      res.status(201).json(mapping);
    } catch (error) {
      if (error instanceof z.ZodError) {
        return res.status(400).json({ error: fromZodError(error).toString() });
      }
      console.error("Error creating field mapping:", error);
      res.status(500).json({ error: "Failed to create field mapping" });
    }
  });

  app.post("/api/erp-pull-endpoints/:id/field-mappings/bulk", async (req, res) => {
    try {
      const endpointId = parseInt(req.params.id);
      const endpoint = await storage.getErpPullEndpoint(endpointId);
      
      if (!endpoint) {
        return res.status(404).json({ error: "Pull endpoint not found" });
      }
      
      const bulkSchema = z.object({
        mappings: z.array(z.object({
          sourceField: z.string().min(1),
          targetField: z.string().min(1),
          targetTable: z.string().min(1),
          transformationType: z.string().optional().nullable(),
          transformationConfig: z.record(z.any()).optional().nullable(),
          isRequired: z.boolean().default(false),
          defaultValue: z.string().optional().nullable(),
          description: z.string().optional().nullable(),
          sortOrder: z.number().int().default(0),
        })),
        replaceExisting: z.boolean().default(true),
      });
      
      const validated = bulkSchema.parse(req.body);
      
      // Delete existing mappings if replacing
      if (validated.replaceExisting) {
        await storage.deleteErpFieldMappingsByEndpoint(endpointId);
      }
      
      // Create new mappings
      const createdMappings = [];
      for (let i = 0; i < validated.mappings.length; i++) {
        const mapping = await storage.createErpFieldMapping({
          ...validated.mappings[i],
          endpointId,
          sortOrder: validated.mappings[i].sortOrder ?? i,
        });
        createdMappings.push(mapping);
      }
      
      res.status(201).json(createdMappings);
    } catch (error) {
      if (error instanceof z.ZodError) {
        return res.status(400).json({ error: fromZodError(error).toString() });
      }
      console.error("Error bulk creating field mappings:", error);
      res.status(500).json({ error: "Failed to bulk create field mappings" });
    }
  });

  app.patch("/api/erp-pull-endpoints/:endpointId/field-mappings/:id", async (req, res) => {
    try {
      const id = parseInt(req.params.id);
      const endpointId = parseInt(req.params.endpointId);
      
      const mapping = await storage.getErpFieldMapping(id);
      if (!mapping || mapping.endpointId !== endpointId) {
        return res.status(404).json({ error: "Field mapping not found" });
      }
      
      const updateSchema = z.object({
        sourceField: z.string().min(1).optional(),
        targetField: z.string().min(1).optional(),
        targetTable: z.string().min(1).optional(),
        transformationType: z.string().optional().nullable(),
        transformationConfig: z.record(z.any()).optional().nullable(),
        isRequired: z.boolean().optional(),
        defaultValue: z.string().optional().nullable(),
        description: z.string().optional().nullable(),
        sortOrder: z.number().int().optional(),
      });
      
      const validated = updateSchema.parse(req.body);
      const updated = await storage.updateErpFieldMapping(id, validated);
      
      res.json(updated);
    } catch (error) {
      if (error instanceof z.ZodError) {
        return res.status(400).json({ error: fromZodError(error).toString() });
      }
      console.error("Error updating field mapping:", error);
      res.status(500).json({ error: "Failed to update field mapping" });
    }
  });

  app.delete("/api/erp-pull-endpoints/:endpointId/field-mappings/:id", async (req, res) => {
    try {
      const id = parseInt(req.params.id);
      const endpointId = parseInt(req.params.endpointId);
      
      const mapping = await storage.getErpFieldMapping(id);
      if (!mapping || mapping.endpointId !== endpointId) {
        return res.status(404).json({ error: "Field mapping not found" });
      }
      
      await storage.deleteErpFieldMapping(id);
      res.status(204).send();
    } catch (error) {
      console.error("Error deleting field mapping:", error);
      res.status(500).json({ error: "Failed to delete field mapping" });
    }
  });

  // ===== ERP Endpoint Testing API (Sandbox) =====
  app.post("/api/erp-pull-endpoints/:id/test", async (req, res) => {
    try {
      const endpointId = parseInt(req.params.id);
      const endpoint = await storage.getErpPullEndpoint(endpointId);
      
      if (!endpoint) {
        return res.status(404).json({ error: "Pull endpoint not found" });
      }
      
      const integration = await storage.getErpIntegration(endpoint.integrationId);
      if (!integration) {
        return res.status(404).json({ error: "ERP integration not found" });
      }
      
      // Build the full URL from base URL + path
      const baseUrl = integration.outboundBaseUrl || '';
      const fullUrl = baseUrl + endpoint.urlPath;
      
      // Check if endpoint URL is in whitelist
      const whitelist = await storage.getWhitelistByIntegration(integration.id);
      const isWhitelisted = whitelist.some(entry => {
        if (!entry.isActive) return false;
        const pattern = entry.urlPattern.replace(/\*/g, '.*');
        const regex = new RegExp(`^${pattern}$`);
        return regex.test(fullUrl);
      });
      
      if (!isWhitelisted) {
        const logEntry = await storage.createErpTestLog({
          endpointId,
          requestUrl: fullUrl,
          requestMethod: endpoint.httpMethod,
          requestHeaders: endpoint.requestHeaders as Record<string, unknown> | null,
          requestBody: endpoint.requestBodyTemplate as Record<string, unknown> | null,
          responseStatus: 403,
          responseBody: { error: "URL not in whitelist" },
          status: "FAILED",
          errorMessage: "Endpoint URL is not whitelisted for this integration",
          responseTimeMs: 0,
        });
        
        await storage.updateErpPullEndpointTestStatus(endpointId, "FAILED");
        
        return res.status(200).json({
          success: false,
          error: "Endpoint URL is not whitelisted for this integration",
          log: logEntry,
        });
      }
      
      const startTime = Date.now();
      
      try {
        // Build request headers
        const headers: Record<string, string> = {
          'Accept': 'application/json',
          'X-App-Id': integration.appId,
          ...(endpoint.requestHeaders as Record<string, string> || {}),
        };
        
        // Build request body if needed
        const bodyTemplate = endpoint.requestBodyTemplate as Record<string, unknown> | null;
        const requestBody = bodyTemplate ? JSON.stringify(bodyTemplate) : undefined;
        
        // Make the actual HTTP request
        const fetchOptions: RequestInit = {
          method: endpoint.httpMethod,
          headers,
          ...(endpoint.httpMethod !== 'GET' && requestBody ? { body: requestBody } : {}),
        };
        
        const response = await fetch(fullUrl, fetchOptions);
        const responseTimeMs = Date.now() - startTime;
        
        let responseBody: string;
        try {
          responseBody = await response.text();
        } catch {
          responseBody = '';
        }
        
        const isSuccess = response.ok;
        const testStatus = isSuccess ? "SUCCESS" : "FAILED";
        
        // Parse response for storage
        let parsedResponseBody: Record<string, unknown> | null = null;
        try {
          parsedResponseBody = JSON.parse(responseBody);
        } catch {
          parsedResponseBody = { raw: responseBody.substring(0, 10000) };
        }
        
        // Log the test
        const logEntry = await storage.createErpTestLog({
          endpointId,
          requestUrl: fullUrl,
          requestMethod: endpoint.httpMethod,
          requestHeaders: headers as Record<string, unknown>,
          requestBody: bodyTemplate,
          responseStatus: response.status,
          responseHeaders: Object.fromEntries(response.headers.entries()) as Record<string, unknown>,
          responseBody: parsedResponseBody,
          status: testStatus,
          errorMessage: isSuccess ? null : `HTTP ${response.status}: ${response.statusText}`,
          responseTimeMs,
        });
        
        // Update endpoint test status
        await storage.updateErpPullEndpointTestStatus(endpointId, testStatus);
        
        res.json({
          success: isSuccess,
          status: response.status,
          statusText: response.statusText,
          headers: Object.fromEntries(response.headers.entries()),
          body: parsedResponseBody || responseBody.substring(0, 5000),
          responseTimeMs,
          log: logEntry,
        });
      } catch (fetchError) {
        const responseTimeMs = Date.now() - startTime;
        const errorMessage = fetchError instanceof Error ? fetchError.message : 'Unknown error';
        
        const logEntry = await storage.createErpTestLog({
          endpointId,
          requestUrl: fullUrl,
          requestMethod: endpoint.httpMethod,
          requestHeaders: endpoint.requestHeaders as Record<string, unknown> | null,
          requestBody: endpoint.requestBodyTemplate as Record<string, unknown> | null,
          responseStatus: 0,
          status: "ERROR",
          errorMessage,
          responseTimeMs,
        });
        
        await storage.updateErpPullEndpointTestStatus(endpointId, "ERROR");
        
        res.json({
          success: false,
          error: errorMessage,
          responseTimeMs,
          log: logEntry,
        });
      }
    } catch (error) {
      console.error("Error testing pull endpoint:", error);
      res.status(500).json({ error: "Failed to test pull endpoint" });
    }
  });

  app.get("/api/erp-pull-endpoints/:id/test-logs", async (req, res) => {
    try {
      const endpointId = parseInt(req.params.id);
      const limit = parseInt(req.query.limit as string) || 20;
      
      const endpoint = await storage.getErpPullEndpoint(endpointId);
      if (!endpoint) {
        return res.status(404).json({ error: "Pull endpoint not found" });
      }
      
      const logs = await storage.getErpTestLogsByEndpoint(endpointId, limit);
      res.json(logs);
    } catch (error) {
      console.error("Error fetching test logs:", error);
      res.status(500).json({ error: "Failed to fetch test logs" });
    }
  });

  // ===== Organizational Units API =====
  app.get("/api/org-units", async (req, res) => {
    try {
      const currentUser = await requireStaff(req, res);
      if (!currentUser) return;
      const { parentId, type } = req.query;
      
      if (type && typeof type === 'string') {
        const units = await storage.getOrgUnitsByType(type);
        return res.json(units);
      }
      
      if (parentId !== undefined) {
        const pid = parentId === 'null' ? null : parseInt(parentId as string);
        const units = await storage.getOrgUnitsByParent(pid);
        return res.json(units);
      }
      
      const units = await storage.getAllOrgUnits();
      res.json(units);
    } catch (error) {
      console.error("Error fetching org units:", error);
      res.status(500).json({ error: "Failed to fetch organizational units" });
    }
  });

  app.get("/api/org-units/:id", async (req, res) => {
    try {
      const currentUser = await requireStaff(req, res);
      if (!currentUser) return;
      const id = parseInt(req.params.id);
      const unit = await storage.getOrgUnit(id);
      
      if (!unit) {
        return res.status(404).json({ error: "Organizational unit not found" });
      }
      
      res.json(unit);
    } catch (error) {
      console.error("Error fetching org unit:", error);
      res.status(500).json({ error: "Failed to fetch organizational unit" });
    }
  });

  app.post("/api/org-units", async (req, res) => {
    try {
      const currentUser = await requireLocalAdmin(req, res);
      if (!currentUser) return;
      const validated = insertOrgUnitSchema.parse(req.body);
      
      const existing = await storage.getOrgUnitByCode(validated.code);
      if (existing) {
        return res.status(400).json({ error: "An organizational unit with this code already exists" });
      }
      
      const unit = await storage.createOrgUnit(validated);
      logAudit(req, { category: 'SYSTEM_CONFIG', action: 'ORG_UNIT_CREATED', targetType: 'org_unit', targetId: String(unit.id), details: { name: validated.name, code: validated.code } });
      res.status(201).json(unit);
    } catch (error) {
      if (error instanceof z.ZodError) {
        return res.status(400).json({ error: fromZodError(error).toString() });
      }
      console.error("Error creating org unit:", error);
      res.status(500).json({ error: "Failed to create organizational unit" });
    }
  });

  app.patch("/api/org-units/:id", async (req, res) => {
    try {
      const currentUser = await requireLocalAdmin(req, res);
      if (!currentUser) return;
      const id = parseInt(req.params.id);
      const validated = insertOrgUnitSchema.partial().parse(req.body);
      
      const unit = await storage.updateOrgUnit(id, validated);
      
      if (!unit) {
        return res.status(404).json({ error: "Organizational unit not found" });
      }
      
      logAudit(req, { category: 'SYSTEM_CONFIG', action: 'ORG_UNIT_UPDATED', targetType: 'org_unit', targetId: String(id), details: { changedFields: Object.keys(validated) } });
      res.json(unit);
    } catch (error) {
      if (error instanceof z.ZodError) {
        return res.status(400).json({ error: fromZodError(error).toString() });
      }
      console.error("Error updating org unit:", error);
      res.status(500).json({ error: "Failed to update organizational unit" });
    }
  });

  app.delete("/api/org-units/:id", async (req, res) => {
    try {
      const currentUser = await requireLocalAdmin(req, res);
      if (!currentUser) return;
      const id = parseInt(req.params.id);
      const unit = await storage.getOrgUnit(id);
      
      if (!unit) {
        return res.status(404).json({ error: "Organizational unit not found" });
      }
      
      const children = await storage.getOrgUnitsByParent(id);
      if (children.length > 0) {
        return res.status(400).json({ error: "Cannot delete organizational unit with child units" });
      }
      
      const libs = await storage.getLibrariesByOrgUnit(id);
      if (libs.length > 0) {
        return res.status(400).json({ error: "Cannot delete organizational unit with associated libraries" });
      }
      
      await storage.deleteOrgUnit(id);
      logAudit(req, { category: 'SYSTEM_CONFIG', action: 'ORG_UNIT_DELETED', targetType: 'org_unit', targetId: String(id) });
      res.status(204).send();
    } catch (error) {
      console.error("Error deleting org unit:", error);
      res.status(500).json({ error: "Failed to delete organizational unit" });
    }
  });

  // ===== Libraries API =====
  app.get("/api/me/library-access", async (req, res) => {
    try {
      const currentUser = await requireStaff(req, res);
      if (!currentUser) return;
      const libraries = await getAccessibleLibrariesForUser(currentUser);
      const pendingRequest = currentUser.role === "LIBRARIAN"
        ? await storage.getPendingLibraryAccessRequest(currentUser.id)
        : null;
      res.json({
        role: currentUser.role,
        hasFullAccess: currentUser.role === "ADMIN",
        hasAccess: currentUser.role !== "LIBRARIAN" || libraries.length > 0,
        libraries,
        pendingRequest: pendingRequest || null,
      });
    } catch (error) {
      console.error("Error fetching current library access:", error);
      res.status(500).json({ error: "Failed to fetch library access" });
    }
  });

  app.get("/api/libraries", async (req, res) => {
    try {
      const currentUser = await requireStaff(req, res);
      if (!currentUser) return;
      const { orgUnitId, active } = req.query;
      
      if (active === 'true') {
        const libs = (await getAccessibleLibrariesForUser(currentUser)).filter((library) => library.isActive);
        return res.json(libs);
      }
      
      if (orgUnitId) {
        const accessible = await getAccessibleLibrariesForUser(currentUser);
        const libs = accessible.filter((library) => library.orgUnitId === parseInt(orgUnitId as string));
        return res.json(libs);
      }
      
      res.json(await getAccessibleLibrariesForUser(currentUser));
    } catch (error) {
      console.error("Error fetching libraries:", error);
      res.status(500).json({ error: "Failed to fetch libraries" });
    }
  });

  app.get("/api/libraries/summaries", async (req, res) => {
    try {
      const currentUser = await requireStaff(req, res);
      if (!currentUser) return;
      const accessibleLibraries = await getAccessibleLibrariesForUser(currentUser);
      const summaries = await storage.getLibrarySummaries(
        accessibleLibraries.map((library) => library.id),
      );
      res.json(summaries);
    } catch (error) {
      console.error("Error fetching library summaries:", error);
      res.status(500).json({ error: "Failed to fetch library summaries" });
    }
  });

  app.get("/api/libraries/:id", async (req, res) => {
    try {
      const id = parseInt(req.params.id);
      if (!await requireLibraryAccess(req, res, id)) return;
      const library = await storage.getLibrary(id);
      
      if (!library) {
        return res.status(404).json({ error: "Library not found" });
      }
      
      res.json(library);
    } catch (error) {
      console.error("Error fetching library:", error);
      res.status(500).json({ error: "Failed to fetch library" });
    }
  });

  app.get("/api/libraries/:id/dashboard", async (req, res) => {
    try {
      const id = parseInt(req.params.id);
      if (isNaN(id) || id <= 0) {
        return res.status(400).json({ error: "Invalid library ID" });
      }
      if (!await requireLibraryAccess(req, res, id)) return;
      const dashboard = await storage.getLibraryDashboard(id);
      res.json(dashboard);
    } catch (error) {
      if (error instanceof Error && error.message.includes("not found")) {
        return res.status(404).json({ error: error.message });
      }
      console.error("Error fetching library dashboard:", error);
      res.status(500).json({ error: "Failed to fetch library dashboard" });
    }
  });

  app.get("/api/libraries/:id/staff", async (req, res) => {
    try {
      const id = parseInt(req.params.id);
      if (isNaN(id) || id <= 0) {
        return res.status(400).json({ error: "Invalid library ID" });
      }
      if (!await requireLibraryAccess(req, res, id)) return;
      const staff = await storage.getLibraryStaff(id);
      res.json(staff);
    } catch (error) {
      console.error("Error fetching library staff:", error);
      res.status(500).json({ error: "Failed to fetch library staff" });
    }
  });

  app.get("/api/libraries/:id/resources", async (req, res) => {
    try {
      const id = parseInt(req.params.id);
      if (isNaN(id) || id <= 0) {
        return res.status(400).json({ error: "Invalid library ID" });
      }
      if (!await requireLibraryAccess(req, res, id)) return;
      
      const { query, format, category, status, limit, offset, attributeValueIds } = req.query;

      const parsedAttrIds = attributeValueIds
        ? String(attributeValueIds).split(',').map(Number).filter(n => !isNaN(n))
        : undefined;

      const result = await storage.getLibraryResources({
        libraryId: id,
        query: query as string | undefined,
        format: format as string | undefined,
        category: category as string | undefined,
        status: status as string | undefined,
        attributeValueIds: parsedAttrIds,
        limit: limit ? parseInt(limit as string) : undefined,
        offset: offset ? parseInt(offset as string) : undefined,
      });
      
      res.json(result);
    } catch (error) {
      console.error("Error fetching library resources:", error);
      res.status(500).json({ error: "Failed to fetch library resources" });
    }
  });

  app.post("/api/libraries", async (req, res) => {
    try {
      const currentUser = await requireLocalAdmin(req, res);
      if (!currentUser) return;
      const validated = insertLibrarySchema.parse(req.body);
      
      const existing = await storage.getLibraryByCode(validated.code);
      if (existing) {
        return res.status(400).json({ error: "A library with this code already exists" });
      }
      
      const library = await storage.createLibrary(validated);
      logAudit(req, { category: 'SYSTEM_CONFIG', action: 'LIBRARY_CREATED', targetType: 'library', targetId: String(library.id), details: { name: validated.name, code: validated.code } });
      res.status(201).json(library);
    } catch (error) {
      if (error instanceof z.ZodError) {
        return res.status(400).json({ error: fromZodError(error).toString() });
      }
      console.error("Error creating library:", error);
      res.status(500).json({ error: "Failed to create library" });
    }
  });

  app.patch("/api/libraries/:id", async (req, res) => {
    try {
      const currentUser = await requireLocalAdmin(req, res);
      if (!currentUser) return;
      const id = parseInt(req.params.id);
      if (isNaN(id) || id <= 0) {
        return res.status(400).json({ error: "Invalid library ID" });
      }
      const existingLibrary = await storage.getLibrary(id);
      if (!existingLibrary) {
        return res.status(404).json({ error: "Library not found" });
      }

      // When the request changes `policies`, require an audit reason + effectiveFrom and create a version.
      const policiesIncluded = req.body && Object.prototype.hasOwnProperty.call(req.body, 'policies');
      const { policyReason, policyEffectiveFrom, ...rest } = req.body || {};
      const validated = insertLibrarySchema.partial().parse(rest);

      let effDate: Date | null = null;
      let reasonStr: string | null = null;
      let actor: { id: number; name: string } | null = null;
      if (policiesIncluded) {
        const currentUser = await requireStaff(req, res);
        if (!currentUser) return;
        if (currentUser.role !== "ADMIN") {
          return res.status(403).json({ error: "Only admins can edit library policy overrides" });
        }
        actor = { id: currentUser.id, name: currentUser.name };
        const metaSchema = z.object({
          policyReason: z.string().min(3, "A reason is required when changing library policies (min 3 chars)").max(500),
          policyEffectiveFrom: z.string().datetime().optional(),
        });
        const meta = metaSchema.parse({ policyReason, policyEffectiveFrom });
        reasonStr = meta.policyReason;
        effDate = meta.policyEffectiveFrom ? new Date(meta.policyEffectiveFrom) : new Date();
      }

      const previousPolicies = (existingLibrary.policies || {}) as Record<string, unknown>;
      const nextPolicies = (validated.policies || {}) as Record<string, unknown>;
      const policyKeys = Array.from(new Set([...Object.keys(previousPolicies), ...Object.keys(nextPolicies)]));
      const changedPolicyFields = policyKeys.filter((key) => JSON.stringify(previousPolicies[key]) !== JSON.stringify(nextPolicies[key]));

      // Write the version row FIRST so the audit/version log is the source of truth even if the mirror write fails.
      if (policiesIncluded && effDate && reasonStr) {
        await storage.createCirculationPolicyVersion({
          scope: 'LIBRARY',
          libraryId: id,
          policy: (validated.policies || {}) as any,
          effectiveFrom: effDate,
          reason: reasonStr,
          createdBy: actor?.id ?? null,
          createdByName: actor?.name ?? null,
        });
      }

      const library = await storage.updateLibrary(id, validated);
      if (!library) {
        return res.status(404).json({ error: "Library not found" });
      }

      if (policiesIncluded && effDate && reasonStr) {
        const isBackdated = effDate.getTime() < Date.now() - 60_000;
        await logAudit(req, {
          category: 'FINES',
          action: 'LIBRARY_POLICY_VERSION_CREATED',
          userId: actor?.id,
          userName: actor?.name,
          targetType: 'policy_version',
          targetId: `LIBRARY:${id}`,
          details: {
            libraryId: id,
            libraryName: existingLibrary.name,
            changedFields: changedPolicyFields,
            previousPolicy: previousPolicies,
            policy: nextPolicies,
            reason: reasonStr,
            effectiveFrom: effDate.toISOString(),
            backdated: isBackdated,
          },
        });
      } else {
        await logAudit(req, { category: 'SYSTEM_CONFIG', action: 'LIBRARY_UPDATED', targetType: 'library', targetId: String(id), details: { changedFields: Object.keys(validated) } });
      }
      res.json(library);
    } catch (error) {
      if (error instanceof z.ZodError) {
        return res.status(400).json({ error: fromZodError(error).toString() });
      }
      console.error("Error updating library:", error);
      res.status(500).json({ error: "Failed to update library" });
    }
  });

  app.delete("/api/libraries/:id", async (req, res) => {
    try {
      const currentUser = await requireLocalAdmin(req, res);
      if (!currentUser) return;
      const id = parseInt(req.params.id);
      const library = await storage.getLibrary(id);
      
      if (!library) {
        return res.status(404).json({ error: "Library not found" });
      }
      
      const copies = await storage.getBookCopiesByLibrary(id);
      if (copies.length > 0) {
        return res.status(400).json({ error: "Cannot delete library with book copies. Transfer or remove copies first." });
      }
      
      await storage.deleteLibrary(id);
      logAudit(req, { category: 'SYSTEM_CONFIG', action: 'LIBRARY_DELETED', targetType: 'library', targetId: String(id) });
      res.status(204).send();
    } catch (error) {
      console.error("Error deleting library:", error);
      res.status(500).json({ error: "Failed to delete library" });
    }
  });

  // ===== Book Copies API =====
  app.get("/api/book-copies", async (req, res) => {
    try {
      const { bookId, libraryId } = req.query;
      
      // Support filtering by both bookId AND libraryId together
      if (bookId && libraryId) {
        const copies = await storage.getBookCopiesByBookAndLibrary(
          parseInt(bookId as string),
          parseInt(libraryId as string)
        );
        return res.json(copies);
      }
      
      if (bookId) {
        const copies = await storage.getBookCopiesByBook(parseInt(bookId as string));
        return res.json(copies);
      }
      
      if (libraryId) {
        const copies = await storage.getBookCopiesByLibrary(parseInt(libraryId as string));
        return res.json(copies);
      }
      
      // Return all copies for inventory audit purposes
      const copies = await storage.getAllBookCopies();
      res.json(copies);
    } catch (error) {
      console.error("Error fetching book copies:", error);
      res.status(500).json({ error: "Failed to fetch book copies" });
    }
  });

  app.get("/api/book-copy-identifiers/audit", async (req, res) => {
    try {
      const currentUser = await requireLocalAdmin(req, res);
      if (!currentUser) return;

      const collisions = await storage.auditBookCopyIdentifierCollisions();
      const affectedCopyIds = Array.from(new Set(collisions.flatMap((collision) => collision.copyIds))).sort((a, b) => a - b);
      res.json({
        collisions,
        collisionCount: collisions.length,
        affectedCopyIds,
      });
    } catch (error) {
      console.error("Error auditing book copy identifiers:", error);
      res.status(500).json({ error: "Failed to audit book copy identifiers" });
    }
  });

  app.get("/api/book-copy-identifiers/remediation-history", async (req, res) => {
    try {
      const currentUser = await requireLocalAdmin(req, res);
      if (!currentUser) return;

      const requestedLimit = Number.parseInt(String(req.query.limit ?? "50"), 10);
      const limit = Number.isFinite(requestedLimit)
        ? Math.min(Math.max(requestedLimit, 1), 100)
        : 50;
      const requestedOffset = Number.parseInt(String(req.query.offset ?? "0"), 10);
      const offset = Number.isFinite(requestedOffset)
        ? Math.max(requestedOffset, 0)
        : 0;
      const result = await storage.queryAuditLogs({
        category: "CATALOG",
        action: "BOOK_COPY_IDENTIFIER_REMEDIATED",
        limit,
        offset,
      });
      const validFields = new Set(["barcode", "internalSSN", "userDefinedSSN"]);
      const events = result.logs.flatMap((log) => {
        const details = log.details as {
          field?: unknown;
          previousValue?: unknown;
          replacement?: unknown;
        } | null;
        const copyId = Number.parseInt(log.targetId ?? "", 10);
        if (
          !Number.isInteger(copyId)
          || !details
          || typeof details.field !== "string"
          || !validFields.has(details.field)
          || (details.previousValue !== null && typeof details.previousValue !== "string")
          || (details.replacement !== null && typeof details.replacement !== "string")
        ) {
          return [];
        }

        return [{
          id: log.id,
          copyId,
          field: details.field,
          previousValue: details.previousValue as string | null,
          replacement: details.replacement as string | null,
          actor: log.userName || (log.userId ? `Administrator ${log.userId}` : "Unknown administrator"),
          actorId: log.userId ?? null,
          timestamp: log.timestamp,
        }];
      });

      res.json({
        events,
        total: result.total,
        limit,
        offset,
        hasMore: offset + result.logs.length < result.total,
      });
    } catch (error) {
      console.error("Error fetching book copy identifier remediation history:", error);
      res.status(500).json({ error: "Failed to fetch identifier remediation history" });
    }
  });

  app.post("/api/book-copy-identifiers/remediate", async (req, res) => {
    try {
      const currentUser = await requireLocalAdmin(req, res);
      if (!currentUser) return;

      const validated = bookCopyIdentifierRemediationSchema.parse(req.body);
      const copy = await storage.getBookCopy(validated.copyId);
      if (!copy) {
        return res.status(404).json({ error: "Book copy not found" });
      }

      const currentValue = copy[validated.field];
      if (currentValue !== validated.expectedValue) {
        return res.status(409).json({
          code: "STALE_AUDIT",
          error: "Book copy changed since the audit; refresh the audit before remediating",
          currentValue,
        });
      }

      const updated = await storage.updateBookCopy(validated.copyId, {
        [validated.field]: validated.replacement,
      });
      if (!updated) {
        return res.status(404).json({ error: "Book copy not found" });
      }

      await logAudit(req, {
        category: "CATALOG",
        action: "BOOK_COPY_IDENTIFIER_REMEDIATED",
        userId: currentUser.id,
        userName: currentUser.name,
        targetType: "book_copy",
        targetId: String(validated.copyId),
        details: {
          field: validated.field,
          previousValue: validated.expectedValue,
          replacement: validated.replacement,
        },
      });
      res.json(updated);
    } catch (error) {
      if (error instanceof z.ZodError) {
        return res.status(400).json({ error: fromZodError(error).toString() });
      }
      if (isBookCopyIdentifierConflict(error)) {
        return res.status(409).json({
          code: "IDENTIFIER_CONFLICT",
          error: "Replacement identifier is already used by another copy",
          conflictingCopyIds: error.conflictingCopyIds,
        });
      }
      console.error("Error remediating book copy identifier:", error);
      res.status(500).json({ error: "Failed to remediate book copy identifier" });
    }
  });

  app.get("/api/book-copies/:id/circulation-history", async (req, res) => {
    try {
      const currentUser = await requireStaff(req, res);
      if (!currentUser) return;
      const id = parseInt(req.params.id);
      const copy = await storage.getBookCopy(id);
      
      if (!copy) {
        return res.status(404).json({ error: "Book copy not found" });
      }
      
      const history = await storage.getCirculationHistoryByCopy(id);
      res.json(history);
    } catch (error) {
      console.error("Error fetching circulation history:", error);
      res.status(500).json({ error: "Failed to fetch circulation history" });
    }
  });

  app.get("/api/book-copies/:id/reviewer-details", async (req, res) => {
    try {
      const currentUser = await requireStaff(req, res);
      if (!currentUser) return;

      const id = parseInt(req.params.id);
      const copy = await storage.getBookCopy(id);

      if (!copy) {
        return res.status(404).json({ error: "Book copy not found" });
      }

      if (currentUser.role !== 'ADMIN') {
        const memberships = await storage.getMembershipsByUser(currentUser.id);
        const canViewCopy = memberships.some(
          membership => membership.isActive && membership.libraryId === copy.libraryId,
        );
        if (!canViewCopy) {
          return res.status(403).json({ error: "You can only view copies from your assigned libraries" });
        }
      }

      const book = await storage.getBook(copy.bookId);
      if (!book) {
        return res.status(404).json({ error: "Book copy is not linked to a book" });
      }

      const [history, libraries] = await Promise.all([
        storage.getCirculationHistoryByCopy(id),
        storage.getAllLibraries(),
      ]);
      const libraryMap = new Map(libraries.map(library => [library.id, library]));

      const enrichedHistory = await Promise.all(history.map(async (record) => {
        const [user, fine] = await Promise.all([
          storage.getUser(record.userId),
          record.status === "RETURNED"
            ? Promise.resolve({
                fineCents: record.fineAmount ?? 0,
                daysOverdue: 0,
                isOverdue: false,
              })
            : computeAccruedFine(record),
        ]);
        const fineOutstanding = Math.max(
          0,
          fine.fineCents - (record.finePaidAmount ?? 0) - (record.fineWaivedAmount ?? 0),
        );
        const damageOutstanding = Math.max(
          0,
          (record.damageCost ?? 0) - (record.damagePaidAmount ?? 0) - (record.damageWaivedAmount ?? 0),
        );

        return {
          ...record,
          userName: user?.name || "Unknown",
          userEmail: user?.email || "",
          libraryName: record.libraryId ? libraryMap.get(record.libraryId)?.name || null : null,
          accruedFine: fine.fineCents,
          fineOutstanding,
          damageOutstanding,
          daysOverdue: fine.daysOverdue,
          isOverdue: fine.isOverdue,
        };
      }));

      res.json({
        book,
        copy,
        library: copy.libraryId ? libraryMap.get(copy.libraryId) || null : null,
        history: enrichedHistory,
      });
    } catch (error) {
      console.error("Error fetching book copy reviewer details:", error);
      res.status(500).json({ error: "Failed to fetch book copy reviewer details" });
    }
  });

  app.get("/api/book-copies/:id", async (req, res) => {
    try {
      const id = parseInt(req.params.id);
      const copy = await storage.getBookCopy(id);
      
      if (!copy) {
        return res.status(404).json({ error: "Book copy not found" });
      }
      
      res.json(copy);
    } catch (error) {
      console.error("Error fetching book copy:", error);
      res.status(500).json({ error: "Failed to fetch book copy" });
    }
  });

  app.get("/api/book-copies/barcode/:barcode", async (req, res) => {
    try {
      const copy = await storage.getBookCopyByBarcode(req.params.barcode);
      
      if (!copy) {
        return res.status(404).json({ error: "Book copy not found" });
      }
      
      res.json(copy);
    } catch (error) {
      console.error("Error fetching book copy by barcode:", error);
      res.status(500).json({ error: "Failed to fetch book copy" });
    }
  });

  app.post("/api/book-copies", async (req, res) => {
    try {
      const currentUser = await requireLocalAdmin(req, res);
      if (!currentUser) return;
      const validated = insertBookCopySchema.parse(req.body);

      const requestedIdentifiers = [
        validated.barcode,
        validated.internalSSN,
        validated.userDefinedSSN,
      ].filter((identifier): identifier is string => Boolean(identifier));
      const existingIdentifierCopies = await storage.getBookCopiesByIdentifiers(requestedIdentifiers);
      if (existingIdentifierCopies.length > 0) {
        return res.status(409).json({
          error: "A copy identifier is already used by another copy",
          conflictingCopyIds: existingIdentifierCopies.map((copy) => copy.id),
        });
      }
      
      const book = await storage.getBook(validated.bookId);
      if (!book) {
        return res.status(400).json({ error: "Book not found" });
      }
      
      if (validated.libraryId) {
        const library = await storage.getLibrary(validated.libraryId);
        if (!library) {
          return res.status(400).json({ error: "Library not found" });
        }
      }
      
      let copy = await storage.createBookCopy(validated);
      const accessionScope = (await storage.getSystemConfig("accession_number_scope"))?.value;
      if (accessionScope === "ORGANIZATION" || (accessionScope === "LIBRARY" && copy.libraryId !== null)) {
        await storage.assignMissingAccessionNumbers(accessionScope, [copy.id]);
        copy = (await storage.getBookCopy(copy.id)) || copy;
      }
      res.status(201).json(copy);
    } catch (error) {
      if (error instanceof z.ZodError) {
        return res.status(400).json({ error: fromZodError(error).toString() });
      }
      if (isBookCopyIdentifierConflict(error)) {
        return res.status(409).json({
          error: "A copy identifier is already used by another copy",
          conflictingCopyIds: error.conflictingCopyIds,
        });
      }
      console.error("Error creating book copy:", error);
      res.status(500).json({ error: "Failed to create book copy" });
    }
  });

  app.patch("/api/book-copies/:id", async (req, res) => {
    try {
      const currentUser = await requireLocalAdmin(req, res);
      if (!currentUser) return;
      const id = parseInt(req.params.id);
      const validated = insertBookCopySchema.partial().parse(req.body);

      const existingCopy = await storage.getBookCopy(id);
      if (!existingCopy) {
        return res.status(404).json({ error: "Book copy not found" });
      }

      const requestedIdentifiers = [
        validated.barcode,
        validated.internalSSN,
        validated.userDefinedSSN,
      ].filter((identifier): identifier is string => Boolean(identifier));
      if (requestedIdentifiers.length > 0) {
        const existingIdentifierCopies = await storage.getBookCopiesByIdentifiers(requestedIdentifiers);
        const conflictingCopies = existingIdentifierCopies.filter((copy) => copy.id !== id);
        if (conflictingCopies.length > 0) {
          return res.status(409).json({
            error: "A copy identifier is already used by another copy",
            conflictingCopyIds: conflictingCopies.map((copy) => copy.id),
          });
        }
      }

      // Check status transition rules if status is being updated
      if (validated.status) {
        // DAMAGED and LOST are final statuses - cannot transition out of them
        const finalStatuses = ['DAMAGED', 'LOST'];
        if (finalStatuses.includes(existingCopy.status) && existingCopy.status !== validated.status) {
          return res.status(400).json({ 
            error: `Cannot change status from ${existingCopy.status}. This is a final status in the book lifecycle.` 
          });
        }
      }
      
      const copy = await storage.updateBookCopy(id, validated);
      
      if (!copy) {
        return res.status(404).json({ error: "Book copy not found" });
      }
      
      res.json(copy);
    } catch (error) {
      if (error instanceof z.ZodError) {
        return res.status(400).json({ error: fromZodError(error).toString() });
      }
      if (isBookCopyIdentifierConflict(error)) {
        return res.status(409).json({
          error: "A copy identifier is already used by another copy",
          conflictingCopyIds: error.conflictingCopyIds,
        });
      }
      console.error("Error updating book copy:", error);
      res.status(500).json({ error: "Failed to update book copy" });
    }
  });

  app.delete("/api/book-copies/:id", async (req, res) => {
    try {
      const currentUser = await requireLocalAdmin(req, res);
      if (!currentUser) return;
      const id = parseInt(req.params.id);
      const copy = await storage.getBookCopy(id);
      
      if (!copy) {
        return res.status(404).json({ error: "Book copy not found" });
      }
      
      if (copy.status === 'CHECKED_OUT') {
        return res.status(400).json({ error: "Cannot delete a checked out book copy" });
      }
      
      await storage.deleteBookCopy(id);
      res.status(204).send();
    } catch (error) {
      console.error("Error deleting book copy:", error);
      res.status(500).json({ error: "Failed to delete book copy" });
    }
  });

  // ===== Resource Allocations API =====
  app.get("/api/allocations/libraries", async (req, res) => {
    try {
      const currentUser = await requireBookAllocationAdmin(req, res);
      if (!currentUser) return;
      const allowedLibraryIds = await getBookAllocationLibraryScope(currentUser);
      const libraries = await storage.getAllLibraries();
      res.json(libraries.filter((library) =>
        library.isActive && (allowedLibraryIds === null || allowedLibraryIds.has(library.id)),
      ));
    } catch (error) {
      console.error("Error fetching allocation libraries:", error);
      res.status(500).json({ error: "Failed to fetch allocation libraries" });
    }
  });

  app.get("/api/allocations/unallocated", async (req, res) => {
    try {
      const currentUser = await requireBookAllocationAdmin(req, res);
      if (!currentUser) return;
      const unallocatedCopies = await storage.getUnallocatedCopiesWithBookInfo();
      res.json(unallocatedCopies);
    } catch (error) {
      console.error("Error fetching unallocated copies:", error);
      res.status(500).json({ error: "Failed to fetch unallocated copies" });
    }
  });

  app.post("/api/allocations/allocate", async (req, res) => {
    try {
      const currentUser = await requireBookAllocationAdmin(req, res);
      if (!currentUser) return;
      const validated = copyAllocationSchema.parse(req.body);
      const { copyIds, libraryId, ssnMode, ssnPrefix } = validated;
      const allowedLibraryIds = await getBookAllocationLibraryScope(currentUser);
      if (allowedLibraryIds !== null && !allowedLibraryIds.has(libraryId)) {
        return res.status(403).json({ error: "You are not assigned to allocate copies to this library" });
      }
      
      const library = await storage.getLibrary(libraryId);
      if (!library) {
        return res.status(404).json({ error: "Library not found" });
      }
      if (currentUser.erpIntegrationId && !library.isActive) {
        return res.status(403).json({ error: "You can only allocate copies to active assigned libraries" });
      }

      const copies = await storage.getBookCopiesByIds(copyIds);
      const copiesById = new Map(copies.map((copy) => [copy.id, copy]));
      const missingCopyIds = copyIds.filter((copyId) => !copiesById.has(copyId));
      if (missingCopyIds.length > 0) {
        return res.status(400).json({ error: `Book copies not found: ${missingCopyIds.join(", ")}` });
      }

      for (const copy of copies) {
        if (copy.libraryId !== null) {
          return res.status(400).json({ error: `Book copy ${copy.barcode} is already allocated to a library` });
        }
      }

      let ssnOptions:
        | { mode: "GENERATE"; prefix?: string }
        | { mode: "SUPPLIED"; assignments: Array<{ copyId: number; ssn: string }> };
      if (ssnMode === "SUPPLIED") {
        const assignments = validated.ssnAssignments ?? [];
        const assignmentCopyIds = assignments.map((assignment) => assignment.copyId);
        if (
          assignments.length !== copyIds.length
          || new Set(assignmentCopyIds).size !== assignments.length
          || assignmentCopyIds.some((copyId) => !copiesById.has(copyId))
        ) {
          return res.status(400).json({ error: "Supply exactly one SSN for every selected copy" });
        }

        const normalizedSsnKeys = assignments.map((assignment) => assignment.ssn.toLocaleLowerCase());
        if (new Set(normalizedSsnKeys).size !== assignments.length) {
          return res.status(400).json({ error: "Supplied SSNs must be unique within the allocation batch" });
        }

        const suppliedSsns = assignments.map((assignment) => assignment.ssn);
        const existingIdentifierCopies = await storage.getBookCopiesByIdentifiers(suppliedSsns);
        const assignedCopyBySsn = new Map(assignments.map((assignment) => [assignment.ssn.toLocaleLowerCase(), assignment.copyId]));
        const conflict = existingIdentifierCopies.find((copy) => {
          const matchedIdentifiers = [copy.barcode, copy.internalSSN, copy.userDefinedSSN]
            .filter(Boolean)
            .map((identifier) => identifier!.toLocaleLowerCase());
          return matchedIdentifiers.some((identifier) => assignedCopyBySsn.has(identifier) && assignedCopyBySsn.get(identifier) !== copy.id);
        });
        if (conflict) {
          const conflictingIdentifier = suppliedSsns.find((ssn) =>
            ssn.toLocaleLowerCase() === conflict.barcode.toLocaleLowerCase()
            || ssn.toLocaleLowerCase() === conflict.internalSSN?.toLocaleLowerCase()
            || ssn.toLocaleLowerCase() === conflict.userDefinedSSN?.toLocaleLowerCase(),
          );
          return res.status(409).json({ error: `SSN "${conflictingIdentifier}" is already used by another copy` });
        }

        ssnOptions = { mode: "SUPPLIED", assignments };
      } else {
        ssnOptions = { mode: "GENERATE", prefix: ssnPrefix };
      }

      const allocatedCopies = await storage.allocateCopies(
        copyIds,
        libraryId,
        ssnOptions,
      );
      
      logAudit(req, {
        category: "INVENTORY",
        action: "BOOK_COPIES_ALLOCATED",
        targetType: "library",
        targetId: String(libraryId),
        details: {
          allocatedCount: allocatedCopies.length,
          copyIds,
          libraryName: library.name,
          ssnMode,
          barcodeReadyCount: allocatedCopies.length,
        },
      });
      res.json({
        success: true,
        allocatedCount: allocatedCopies.length,
        barcodeReadyCount: allocatedCopies.length,
        copies: allocatedCopies,
      });
    } catch (error) {
      if (error instanceof z.ZodError) {
        return res.status(400).json({ error: fromZodError(error).toString() });
      }
      if (error instanceof Error && error.message.startsWith("Allocation changed")) {
        return res.status(409).json({ error: error.message });
      }
      console.error("Error allocating copies:", error);
      res.status(500).json({ error: "Failed to allocate copies" });
    }
  });

  // ===== Book Transfers API =====
  app.get("/api/book-transfers", async (req, res) => {
    try {
      const currentUser = await requireStaff(req, res);
      if (!currentUser) return;
      const { sourceLibraryId, destinationLibraryId, status } = req.query;
      if (currentUser.role === "LIBRARIAN") {
        const memberships = await storage.getMembershipsByUser(currentUser.id);
        const now = new Date();
        const ids = new Set(memberships.filter((membership) =>
          membership.isActive && (!membership.expiresAt || membership.expiresAt > now),
        ).map((membership) => membership.libraryId));
        if (sourceLibraryId && !ids.has(Number(sourceLibraryId))) return res.status(403).json({ error: "Library access required" });
        if (destinationLibraryId && !ids.has(Number(destinationLibraryId))) return res.status(403).json({ error: "Library access required" });
        const transfers = await storage.getPendingTransfers();
        return res.json(transfers.filter((transfer) => ids.has(transfer.sourceLibraryId) || ids.has(transfer.destinationLibraryId)));
      }
      if (currentUser.erpIntegrationId) return res.status(403).json({ error: "Local administrator access required" });
      
      if (status === 'PENDING') {
        const transfers = await storage.getPendingTransfers();
        return res.json(transfers);
      }
      
      if (sourceLibraryId) {
        const transfers = await storage.getTransfersBySourceLibrary(parseInt(sourceLibraryId as string));
        return res.json(transfers);
      }
      
      if (destinationLibraryId) {
        const transfers = await storage.getTransfersByDestinationLibrary(parseInt(destinationLibraryId as string));
        return res.json(transfers);
      }
      
      const pending = await storage.getPendingTransfers();
      res.json(pending);
    } catch (error) {
      console.error("Error fetching book transfers:", error);
      res.status(500).json({ error: "Failed to fetch book transfers" });
    }
  });

  app.get("/api/book-transfers/:id", async (req, res) => {
    try {
      const currentUser = await requireStaff(req, res);
      if (!currentUser) return;
      const id = parseInt(req.params.id);
      const transfer = await storage.getBookTransfer(id);
      
      if (!transfer) {
        return res.status(404).json({ error: "Book transfer not found" });
      }
      if (currentUser.role === "LIBRARIAN") {
        const memberships = await storage.getMembershipsByUser(currentUser.id);
        const now = new Date();
        const allowed = memberships.some((membership) => membership.isActive
          && (!membership.expiresAt || membership.expiresAt > now)
          && (membership.libraryId === transfer.sourceLibraryId || membership.libraryId === transfer.destinationLibraryId));
        if (!allowed) return res.status(403).json({ error: "Library access required" });
      } else if (currentUser.erpIntegrationId) {
        return res.status(403).json({ error: "Local administrator access required" });
      }
      
      res.json(transfer);
    } catch (error) {
      console.error("Error fetching book transfer:", error);
      res.status(500).json({ error: "Failed to fetch book transfer" });
    }
  });

  app.post("/api/book-transfers", async (req, res) => {
    try {
      const currentUser = await requireLocalAdmin(req, res);
      if (!currentUser) return;
      const validated = insertBookTransferSchema.parse(req.body);
      
      const copy = await storage.getBookCopy(validated.bookCopyId);
      if (!copy) {
        return res.status(400).json({ error: "Book copy not found" });
      }
      
      if (copy.status === 'CHECKED_OUT') {
        return res.status(400).json({ error: "Cannot transfer a checked out book" });
      }
      
      if (copy.libraryId !== validated.sourceLibraryId) {
        return res.status(400).json({ error: "Book copy is not at the source library" });
      }
      
      if (validated.sourceLibraryId === validated.destinationLibraryId) {
        return res.status(400).json({ error: "Source and destination libraries must be different" });
      }
      
      await storage.updateBookCopy(copy.id, { status: 'IN_TRANSIT' });
      
      const transfer = await storage.createBookTransfer(validated);
      res.status(201).json(transfer);
    } catch (error) {
      if (error instanceof z.ZodError) {
        return res.status(400).json({ error: fromZodError(error).toString() });
      }
      console.error("Error creating book transfer:", error);
      res.status(500).json({ error: "Failed to create book transfer" });
    }
  });

  app.patch("/api/book-transfers/:id", async (req, res) => {
    try {
      const currentUser = await requireLocalAdmin(req, res);
      if (!currentUser) return;
      const id = parseInt(req.params.id);
      const { status, approvedBy, notes } = req.body;
      
      const transfer = await storage.getBookTransfer(id);
      if (!transfer) {
        return res.status(404).json({ error: "Book transfer not found" });
      }
      
      const updateData: any = {};
      
      if (status === 'APPROVED' && transfer.status === 'PENDING') {
        updateData.status = 'APPROVED';
        updateData.approvalDate = new Date();
        if (approvedBy) updateData.approvedBy = approvedBy;
      } else if (status === 'IN_TRANSIT' && transfer.status === 'APPROVED') {
        updateData.status = 'IN_TRANSIT';
      } else if (status === 'COMPLETED' && (transfer.status === 'IN_TRANSIT' || transfer.status === 'APPROVED')) {
        updateData.status = 'COMPLETED';
        updateData.completionDate = new Date();
        
        await storage.updateBookCopy(transfer.bookCopyId, { 
          libraryId: transfer.destinationLibraryId,
          status: 'AVAILABLE'
        });
      } else if (status === 'CANCELLED' && transfer.status === 'PENDING') {
        updateData.status = 'CANCELLED';
        
        await storage.updateBookCopy(transfer.bookCopyId, { status: 'AVAILABLE' });
      }
      
      if (notes) updateData.notes = notes;
      
      const updated = await storage.updateBookTransfer(id, updateData);
      res.json(updated);
    } catch (error) {
      console.error("Error updating book transfer:", error);
      res.status(500).json({ error: "Failed to update book transfer" });
    }
  });

  // ===== Library Memberships API =====
  app.get("/api/admin/messages", async (req, res) => {
    try {
      const currentUser = await requireLocalAdmin(req, res);
      if (!currentUser) return;
      const rawStatus = typeof req.query.status === "string" ? req.query.status : undefined;
      const status = rawStatus === "PENDING" || rawStatus === "RESOLVED" ? rawStatus : undefined;
      res.json(await storage.getLibraryAccessRequests(status));
    } catch (error) {
      console.error("Error fetching administrator messages:", error);
      res.status(500).json({ error: "Failed to fetch administrator messages" });
    }
  });

  app.patch("/api/admin/messages/:id/resolve", async (req, res) => {
    try {
      const currentUser = await requireLocalAdmin(req, res);
      if (!currentUser) return;
      const id = parseInt(req.params.id);
      if (!Number.isInteger(id) || id <= 0) {
        return res.status(400).json({ error: "Invalid message ID" });
      }
      const request = (await storage.getLibraryAccessRequests("PENDING")).find((item) => item.id === id);
      if (!request) {
        return res.status(404).json({ error: "Message not found or already resolved" });
      }
      const requesterMemberships = await storage.getStaffLibraryAllocations(request.requesterId);
      if (requesterMemberships.length === 0) {
        return res.status(400).json({ error: "Assign at least one library before resolving this request" });
      }
      const resolutionNote = z.object({ resolutionNote: z.string().max(1000).optional() }).parse(req.body || {}).resolutionNote;
      const resolved = await storage.resolveLibraryAccessRequest(id, currentUser.id, resolutionNote);
      if (!resolved) {
        return res.status(404).json({ error: "Message not found or already resolved" });
      }
      await logAudit(req, {
        category: "STAFF_ALLOCATION",
        action: "LIBRARY_ACCESS_REQUEST_RESOLVED",
        userId: currentUser.id,
        userName: currentUser.username,
        targetType: "library_access_request",
        targetId: String(id),
        details: { requesterId: request.requesterId, resolutionNote },
      });
      res.json(resolved);
    } catch (error) {
      if (error instanceof z.ZodError) {
        return res.status(400).json({ error: fromZodError(error).toString() });
      }
      console.error("Error resolving administrator message:", error);
      res.status(500).json({ error: "Failed to resolve administrator message" });
    }
  });

  app.patch("/api/admin/messages/:id/allocate", async (req, res) => {
    try {
      const currentUser = await requireLocalAdmin(req, res);
      if (!currentUser) return;
      const id = parseInt(req.params.id);
      const { libraryId, resolutionNote } = z.object({
        libraryId: z.coerce.number().int().positive(),
        resolutionNote: z.string().max(1000).optional(),
      }).parse(req.body || {});
      const request = (await storage.getLibraryAccessRequests("PENDING")).find((item) => item.id === id);
      if (!request) {
        return res.status(404).json({ error: "Message not found or already resolved" });
      }
      const library = await storage.getLibrary(libraryId);
      if (!library || !library.isActive) {
        return res.status(404).json({ error: "Active library not found" });
      }
      const membership = await storage.allocateStaffToLibrary(
        request.requesterId,
        libraryId,
        currentUser.id,
        resolutionNote || "Allocated from library access request",
      );
      const resolved = await storage.resolveLibraryAccessRequest(
        id,
        currentUser.id,
        resolutionNote || `Allocated to ${library.name}`,
        "ALLOCATED",
      );
      if (!resolved) {
        return res.status(409).json({ error: "Library was allocated, but the request was already resolved" });
      }
      await logAudit(req, {
        category: "STAFF_ALLOCATION",
        action: "LIBRARY_ACCESS_REQUEST_ALLOCATED",
        userId: currentUser.id,
        userName: currentUser.username,
        targetType: "library_access_request",
        targetId: String(id),
        details: { requesterId: request.requesterId, libraryId, libraryName: library.name, resolutionNote },
      });
      res.json({ success: true, membership, request: resolved });
    } catch (error) {
      if (error instanceof z.ZodError) {
        return res.status(400).json({ error: fromZodError(error).toString() });
      }
      console.error("Error allocating library from administrator message:", error);
      res.status(500).json({ error: "Failed to allocate library from message" });
    }
  });

  app.patch("/api/admin/messages/:id/reject", async (req, res) => {
    try {
      const currentUser = await requireLocalAdmin(req, res);
      if (!currentUser) return;
      const id = parseInt(req.params.id);
      if (!Number.isInteger(id) || id <= 0) {
        return res.status(400).json({ error: "Invalid message ID" });
      }
      const request = (await storage.getLibraryAccessRequests("PENDING")).find((item) => item.id === id);
      if (!request) {
        return res.status(404).json({ error: "Message not found or already resolved" });
      }
      const resolutionNote = z.object({ resolutionNote: z.string().max(1000).optional() }).parse(req.body || {}).resolutionNote;
      const rejected = await storage.resolveLibraryAccessRequest(
        id,
        currentUser.id,
        resolutionNote || "Request rejected by administrator",
        "REJECTED",
      );
      if (!rejected) {
        return res.status(404).json({ error: "Message not found or already resolved" });
      }
      await logAudit(req, {
        category: "STAFF_ALLOCATION",
        action: "LIBRARY_ACCESS_REQUEST_REJECTED",
        userId: currentUser.id,
        userName: currentUser.username,
        targetType: "library_access_request",
        targetId: String(id),
        details: { requesterId: request.requesterId, resolutionNote },
      });
      res.json({ success: true, request: rejected });
    } catch (error) {
      if (error instanceof z.ZodError) {
        return res.status(400).json({ error: fromZodError(error).toString() });
      }
      console.error("Error rejecting administrator message:", error);
      res.status(500).json({ error: "Failed to reject library access request" });
    }
  });

  app.post("/api/library-access-requests", async (req, res) => {
    try {
      const currentUser = await requireStaff(req, res);
      if (!currentUser) return;
      if (currentUser.role !== "LIBRARIAN") {
        return res.status(403).json({ error: "Only librarians can request library access" });
      }
      const memberships = await storage.getStaffLibraryAllocations(currentUser.id);
      if (memberships.length > 0) {
        return res.status(400).json({ error: "You already have library access" });
      }
      const existing = await storage.getPendingLibraryAccessRequest(currentUser.id);
      if (existing) {
        return res.status(409).json({ error: "Your library access request is already pending", request: existing });
      }
      const validated = insertLibraryAccessRequestSchema.parse({
        requesterId: currentUser.id,
        message: `${currentUser.name} is requesting access to a library.`,
      });
      const request = await storage.createLibraryAccessRequest(validated);
      await logAudit(req, {
        category: "STAFF_ALLOCATION",
        action: "LIBRARY_ACCESS_REQUESTED",
        userId: currentUser.id,
        userName: currentUser.username,
        targetType: "library_access_request",
        targetId: String(request.id),
      });
      res.status(201).json({ success: true, request });
    } catch (error) {
      if (error instanceof z.ZodError) {
        return res.status(400).json({ error: fromZodError(error).toString() });
      }
      console.error("Error creating library access request:", error);
      res.status(500).json({ error: "Failed to send library access request" });
    }
  });

  app.get("/api/library-memberships", async (req, res) => {
    try {
      const currentUser = await requireLocalAdmin(req, res);
      if (!currentUser) return;
      const { userId, libraryId } = req.query;
      
      if (userId) {
        const memberships = await storage.getMembershipsByUser(parseInt(userId as string));
        return res.json(memberships);
      }
      
      if (libraryId) {
        const memberships = await storage.getMembershipsByLibrary(parseInt(libraryId as string));
        return res.json(memberships);
      }
      
      res.status(400).json({ error: "Either userId or libraryId is required" });
    } catch (error) {
      console.error("Error fetching library memberships:", error);
      res.status(500).json({ error: "Failed to fetch library memberships" });
    }
  });

  app.post("/api/library-memberships", async (req, res) => {
    try {
      const currentUser = await requireLocalAdmin(req, res);
      if (!currentUser) return;
      const validated = insertLibraryMembershipSchema.parse(req.body);
      
      const user = await storage.getUser(validated.userId);
      if (!user) {
        return res.status(400).json({ error: "User not found" });
      }
      
      const library = await storage.getLibrary(validated.libraryId);
      if (!library) {
        return res.status(400).json({ error: "Library not found" });
      }
      
      const membership = await storage.createLibraryMembership(validated);
      res.status(201).json(membership);
    } catch (error) {
      if (error instanceof z.ZodError) {
        return res.status(400).json({ error: fromZodError(error).toString() });
      }
      console.error("Error creating library membership:", error);
      res.status(500).json({ error: "Failed to create library membership" });
    }
  });

  app.patch("/api/library-memberships/:id", async (req, res) => {
    try {
      const currentUser = await requireLocalAdmin(req, res);
      if (!currentUser) return;
      const id = parseInt(req.params.id);
      const validated = insertLibraryMembershipSchema.partial().parse(req.body);
      
      const membership = await storage.updateLibraryMembership(id, validated);
      
      if (!membership) {
        return res.status(404).json({ error: "Library membership not found" });
      }
      
      res.json(membership);
    } catch (error) {
      if (error instanceof z.ZodError) {
        return res.status(400).json({ error: fromZodError(error).toString() });
      }
      console.error("Error updating library membership:", error);
      res.status(500).json({ error: "Failed to update library membership" });
    }
  });

  app.delete("/api/library-memberships/:id", async (req, res) => {
    try {
      const currentUser = await requireLocalAdmin(req, res);
      if (!currentUser) return;
      const id = parseInt(req.params.id);
      const membership = await storage.getLibraryMembership(id);
      
      if (!membership) {
        return res.status(404).json({ error: "Library membership not found" });
      }
      
      await storage.deleteLibraryMembership(id);
      res.status(204).send();
    } catch (error) {
      console.error("Error deleting library membership:", error);
      res.status(500).json({ error: "Failed to delete library membership" });
    }
  });

  // ===== Staff Library Allocation API (Super Admin Only) =====
  app.get("/api/staff-allocations/:staffUserId", async (req, res) => {
    try {
      const currentUser = await requireLocalAdmin(req, res);
      if (!currentUser) return;
      
      const staffUserId = parseInt(req.params.staffUserId);
      const allocations = await storage.getStaffLibraryAllocations(staffUserId);
      
      // Get library details for each allocation
      const libraryIds = allocations.map(a => a.libraryId);
      const libraries = await storage.getAllLibraries();
      const libraryMap = new Map(libraries.map(l => [l.id, l]));
      
      const enriched = allocations.map(a => ({
        ...a,
        library: libraryMap.get(a.libraryId),
      }));
      
      res.json(enriched);
    } catch (error) {
      console.error("Error fetching staff allocations:", error);
      res.status(500).json({ error: "Failed to fetch staff allocations" });
    }
  });

  app.post("/api/staff-allocations/:staffUserId/allocate", async (req, res) => {
    try {
      const currentUser = await requireLocalAdmin(req, res);
      if (!currentUser) return;
      
      const staffUserId = parseInt(req.params.staffUserId);
      const { libraryId, reason } = req.body;
      
      if (!libraryId) {
        return res.status(400).json({ error: "libraryId is required" });
      }
      
      // Verify staff user exists and is a staff member
      const staffUser = await storage.getUser(staffUserId);
      if (!staffUser) {
        return res.status(404).json({ error: "Staff user not found" });
      }
      if (staffUser.category !== 'STAFF') {
        return res.status(400).json({ error: "User is not a staff member" });
      }
      
      // Verify library exists
      const library = await storage.getLibrary(libraryId);
      if (!library) {
        return res.status(404).json({ error: "Library not found" });
      }
      
      const membership = await storage.allocateStaffToLibrary(
        staffUserId, 
        libraryId, 
        currentUser.id,
        reason
      );
      
      res.status(201).json({ 
        success: true, 
        message: `${staffUser.name} allocated to ${library.name}`,
        membership 
      });
    } catch (error) {
      console.error("Error allocating staff to library:", error);
      res.status(500).json({ error: "Failed to allocate staff to library" });
    }
  });

  app.post("/api/staff-allocations/:staffUserId/deallocate", async (req, res) => {
    try {
      const currentUser = await requireLocalAdmin(req, res);
      if (!currentUser) return;
      
      const staffUserId = parseInt(req.params.staffUserId);
      const { libraryId, reason } = req.body;
      
      if (!libraryId) {
        return res.status(400).json({ error: "libraryId is required" });
      }
      
      const staffUser = await storage.getUser(staffUserId);
      const library = await storage.getLibrary(libraryId);
      
      const success = await storage.deallocateStaffFromLibrary(
        staffUserId, 
        libraryId, 
        currentUser.id,
        reason
      );
      
      if (!success) {
        return res.status(404).json({ error: "Staff member is not allocated to this library" });
      }
      
      res.json({ 
        success: true, 
        message: `${staffUser?.name || 'Staff'} deallocated from ${library?.name || 'library'}` 
      });
    } catch (error) {
      console.error("Error deallocating staff from library:", error);
      res.status(500).json({ error: "Failed to deallocate staff from library" });
    }
  });

  app.get("/api/staff-allocation-logs", async (req, res) => {
    try {
      const sessionId = getSessionId(req);
      if (!sessionId) {
        return res.status(401).json({ error: "Authentication required" });
      }
      const session = await storage.getSession(sessionId);
      if (!session) {
        return res.status(401).json({ error: "Invalid session" });
      }
      
      const currentUser = await storage.getUser(session.userId);
      if (!currentUser || currentUser.role !== 'ADMIN') {
        return res.status(403).json({ error: "Only super admin can view allocation logs" });
      }
      
      const { staffUserId } = req.query;
      const logs = await storage.getStaffAllocationLogsWithDetails(
        staffUserId ? parseInt(staffUserId as string) : undefined
      );
      
      res.json(logs);
    } catch (error) {
      console.error("Error fetching staff allocation logs:", error);
      res.status(500).json({ error: "Failed to fetch staff allocation logs" });
    }
  });

  // Audit Logs API (Local Admin Only)
  app.get("/api/audit-logs", async (req, res) => {
    try {
      const currentUser = await requireLocalAdmin(req, res);
      if (!currentUser) return;

      const { category, action, userId, status, startDate, endDate, search, limit, offset } = req.query;

      const filters: any = {};
      if (category) filters.category = category as string;
      if (action) filters.action = action as string;
      if (userId) filters.userId = parseInt(userId as string);
      if (status) filters.status = status as string;
      if (startDate) filters.startDate = new Date(startDate as string);
      if (endDate) filters.endDate = new Date(endDate as string);
      if (search) filters.search = search as string;
      if (limit) filters.limit = parseInt(limit as string);
      if (offset) filters.offset = parseInt(offset as string);

      const result = await storage.queryAuditLogs(filters);
      res.json(result);
    } catch (error) {
      console.error("Error fetching audit logs:", error);
      res.status(500).json({ error: "Failed to fetch audit logs" });
    }
  });

  // Audit Config API (Local Admin Only)
  app.get("/api/audit-config", async (req, res) => {
    try {
      const currentUser = await requireLocalAdmin(req, res);
      if (!currentUser) return;

      const allConfig = await storage.getAllSystemConfig();
      const auditConfig = allConfig
        .filter(c => c.key.startsWith('audit.'))
        .map(c => ({
          key: c.key,
          category: c.key.replace('audit.', ''),
          enabled: c.value === 'true',
          description: c.description,
        }));

      res.json(auditConfig);
    } catch (error) {
      console.error("Error fetching audit config:", error);
      res.status(500).json({ error: "Failed to fetch audit configuration" });
    }
  });

  app.patch("/api/audit-config/:category", async (req, res) => {
    try {
      const currentUser = await requireLocalAdmin(req, res);
      if (!currentUser) return;

      const { category } = req.params;
      const { enabled } = req.body;

      if (typeof enabled !== 'boolean') {
        return res.status(400).json({ error: "enabled must be a boolean" });
      }

      const key = `audit.${category}`;
      const existing = await storage.getSystemConfig(key);
      if (!existing) {
        return res.status(404).json({ error: "Audit category not found" });
      }

      await storage.setSystemConfig({
        key,
        value: enabled ? 'true' : 'false',
        category: 'audit',
        description: existing.description || category,
      });

      invalidateAuditConfigCache();

      logAudit(req, {
        category: 'SYSTEM_CONFIG',
        action: 'AUDIT_CONFIG_CHANGED',
        userId: currentUser.id,
        userName: currentUser.name,
        targetType: 'audit_config',
        targetId: category,
        details: { category, enabled },
      });

      res.json({ success: true, category, enabled });
    } catch (error) {
      console.error("Error updating audit config:", error);
      res.status(500).json({ error: "Failed to update audit configuration" });
    }
  });

  // ===== Search Attributes API =====

  // Search Attribute Types
  app.get("/api/search-attributes/types", async (req, res) => {
    try {
      const types = await storage.getAllSearchAttributeTypes();
      const typesWithValues = await Promise.all(
        types.map(async (type) => {
          const values = await storage.getSearchAttributeValuesByType(type.id);
          return { ...type, values };
        })
      );
      res.json(typesWithValues);
    } catch (error) {
      console.error("Error fetching search attribute types:", error);
      res.status(500).json({ error: "Failed to fetch search attribute types" });
    }
  });

  app.post("/api/search-attributes/types", async (req, res) => {
    try {
      const currentUser = await requireLocalAdmin(req, res);
      if (!currentUser) return;
      const validated = insertSearchAttributeTypeSchema.parse(req.body);
      const type = await storage.createSearchAttributeType(validated);
      logAudit(req, { category: 'CATALOG', action: 'SEARCH_ATTR_TYPE_CREATED', targetType: 'search_attribute_type', targetId: String(type.id), details: { name: type.name } });
      res.status(201).json(type);
    } catch (error) {
      if (error instanceof z.ZodError) {
        return res.status(400).json({ error: fromZodError(error).toString() });
      }
      console.error("Error creating search attribute type:", error);
      res.status(500).json({ error: "Failed to create search attribute type" });
    }
  });

  app.patch("/api/search-attributes/types/:id", async (req, res) => {
    try {
      const currentUser = await requireLocalAdmin(req, res);
      if (!currentUser) return;
      const id = parseInt(req.params.id);
      const validated = insertSearchAttributeTypeSchema.partial().parse(req.body);
      const type = await storage.updateSearchAttributeType(id, validated);
      if (!type) return res.status(404).json({ error: "Search attribute type not found" });
      logAudit(req, { category: 'CATALOG', action: 'SEARCH_ATTR_TYPE_UPDATED', targetType: 'search_attribute_type', targetId: String(id), details: { changedFields: Object.keys(validated) } });
      res.json(type);
    } catch (error) {
      if (error instanceof z.ZodError) {
        return res.status(400).json({ error: fromZodError(error).toString() });
      }
      console.error("Error updating search attribute type:", error);
      res.status(500).json({ error: "Failed to update search attribute type" });
    }
  });

  app.delete("/api/search-attributes/types/:id", async (req, res) => {
    try {
      const currentUser = await requireLocalAdmin(req, res);
      if (!currentUser) return;
      const id = parseInt(req.params.id);
      const deleted = await storage.deleteSearchAttributeType(id);
      if (!deleted) return res.status(404).json({ error: "Search attribute type not found" });
      logAudit(req, { category: 'CATALOG', action: 'SEARCH_ATTR_TYPE_DELETED', targetType: 'search_attribute_type', targetId: String(id) });
      res.status(204).send();
    } catch (error) {
      console.error("Error deleting search attribute type:", error);
      res.status(500).json({ error: "Failed to delete search attribute type" });
    }
  });

  // Search Attribute Values
  app.get("/api/search-attributes/types/:typeId/values", async (req, res) => {
    try {
      const typeId = parseInt(req.params.typeId);
      const values = await storage.getSearchAttributeValuesByType(typeId);
      res.json(values);
    } catch (error) {
      console.error("Error fetching search attribute values:", error);
      res.status(500).json({ error: "Failed to fetch search attribute values" });
    }
  });

  app.post("/api/search-attributes/types/:typeId/values", async (req, res) => {
    try {
      const currentUser = await requireLocalAdmin(req, res);
      if (!currentUser) return;
      const typeId = parseInt(req.params.typeId);
      const type = await storage.getSearchAttributeType(typeId);
      if (!type) return res.status(404).json({ error: "Search attribute type not found" });

      const validated = insertSearchAttributeValueSchema.parse({
        ...req.body,
        attributeTypeId: typeId,
      });
      const value = await storage.createSearchAttributeValue(validated);
      logAudit(req, { category: 'CATALOG', action: 'SEARCH_ATTR_VALUE_CREATED', targetType: 'search_attribute_value', targetId: String(value.id), details: { typeName: type.name, value: value.value } });
      res.status(201).json(value);
    } catch (error) {
      if (error instanceof z.ZodError) {
        return res.status(400).json({ error: fromZodError(error).toString() });
      }
      console.error("Error creating search attribute value:", error);
      res.status(500).json({ error: "Failed to create search attribute value" });
    }
  });

  app.post("/api/search-attributes/types/:typeId/values/bulk", async (req, res) => {
    try {
      const currentUser = await requireLocalAdmin(req, res);
      if (!currentUser) return;
      const typeId = parseInt(req.params.typeId);
      if (!Number.isInteger(typeId) || typeId <= 0) {
        return res.status(400).json({ error: "Invalid search attribute type" });
      }

      const type = await storage.getSearchAttributeType(typeId);
      if (!type) return res.status(404).json({ error: "Search attribute type not found" });

      const validated = z.object({
        values: z.array(z.string().trim().min(1).max(500)).min(1).max(10000),
      }).parse(req.body);
      const requestedValues = Array.from(new Set(validated.values));
      const created = await storage.createSearchAttributeValues(typeId, requestedValues);
      const skippedCount = requestedValues.length - created.length;

      logAudit(req, {
        category: "CATALOG",
        action: "SEARCH_ATTR_VALUES_BULK_CREATED",
        targetType: "search_attribute_type",
        targetId: String(typeId),
        details: {
          typeName: type.name,
          requestedCount: requestedValues.length,
          createdCount: created.length,
          skippedCount,
        },
      });

      res.status(201).json({
        createdCount: created.length,
        skippedCount,
        values: created,
      });
    } catch (error) {
      if (error instanceof z.ZodError) {
        return res.status(400).json({ error: fromZodError(error).toString() });
      }
      console.error("Error creating search attribute values in bulk:", error);
      res.status(500).json({ error: "Failed to create search attribute values" });
    }
  });

  app.patch("/api/search-attributes/values/:id", async (req, res) => {
    try {
      const currentUser = await requireLocalAdmin(req, res);
      if (!currentUser) return;
      const id = parseInt(req.params.id);
      const validated = insertSearchAttributeValueSchema.partial().parse(req.body);
      const value = await storage.updateSearchAttributeValue(id, validated);
      if (!value) return res.status(404).json({ error: "Search attribute value not found" });
      res.json(value);
    } catch (error) {
      if (error instanceof z.ZodError) {
        return res.status(400).json({ error: fromZodError(error).toString() });
      }
      console.error("Error updating search attribute value:", error);
      res.status(500).json({ error: "Failed to update search attribute value" });
    }
  });

  app.delete("/api/search-attributes/values/:id", async (req, res) => {
    try {
      const currentUser = await requireLocalAdmin(req, res);
      if (!currentUser) return;
      const id = parseInt(req.params.id);
      const deleted = await storage.deleteSearchAttributeValue(id);
      if (!deleted) return res.status(404).json({ error: "Search attribute value not found" });
      res.status(204).send();
    } catch (error) {
      console.error("Error deleting search attribute value:", error);
      res.status(500).json({ error: "Failed to delete search attribute value" });
    }
  });

  app.post("/api/search-attributes/bulk-assign", async (req, res) => {
    try {
      const currentUser = await requireLocalAdmin(req, res);
      if (!currentUser) return;
      const arrayOfPositiveIntegers = z.array(z.number().int().positive()).min(1);
      const targetIds = z.array(z.number().int().positive());
      const validated = z.object({
        attributeValueIds: arrayOfPositiveIntegers,
        bookIds: targetIds,
        digitalResourceIds: targetIds,
      }).parse(req.body);

      if (validated.bookIds.length === 0 && validated.digitalResourceIds.length === 0) {
        return res.status(400).json({ error: "Select at least one book or digital resource" });
      }

      const attributeValueIds = Array.from(new Set(validated.attributeValueIds));
      const bookIds = Array.from(new Set(validated.bookIds));
      const digitalResourceIds = Array.from(new Set(validated.digitalResourceIds));

      const attributeValues = await Promise.all(
        attributeValueIds.map((id) => storage.getSearchAttributeValue(id)),
      );
      if (attributeValues.some((value) => !value)) {
        return res.status(400).json({ error: "One or more search attribute values were not found" });
      }

      const [books, digitalResources] = await Promise.all([
        Promise.all(bookIds.map((id) => storage.getBook(id))),
        Promise.all(digitalResourceIds.map((id) => storage.getDigitalResource(id))),
      ]);
      if (books.some((book) => !book)) {
        return res.status(400).json({ error: "One or more books were not found" });
      }
      if (digitalResources.some((resource) => !resource)) {
        return res.status(400).json({ error: "One or more digital resources were not found" });
      }

      await Promise.all([
        ...bookIds.map((bookId) => storage.setResourceSearchAttributes(bookId, attributeValueIds)),
        ...digitalResourceIds.map((resourceId) => storage.setDigitalResourceSearchAttributes(resourceId, attributeValueIds)),
      ]);

      logAudit(req, {
        category: "CATALOG",
        action: "SEARCH_ATTRS_BULK_ASSIGNED",
        targetType: "resources",
        targetId: `${bookIds.length} books, ${digitalResourceIds.length} digital resources`,
        details: {
          attributeValueIds,
          booksUpdated: bookIds.length,
          digitalResourcesUpdated: digitalResourceIds.length,
        },
      });

      res.json({
        booksUpdated: bookIds.length,
        digitalResourcesUpdated: digitalResourceIds.length,
      });
    } catch (error) {
      if (error instanceof z.ZodError) {
        return res.status(400).json({ error: fromZodError(error).toString() });
      }
      console.error("Error bulk assigning search attributes:", error);
      res.status(500).json({ error: "Failed to assign search attributes" });
    }
  });

  // Resource Search Attribute Assignments
  app.get("/api/books/:bookId/search-attributes", async (req, res) => {
    try {
      const bookId = parseInt(req.params.bookId);
      const attrs = await storage.getResourceSearchAttributes(bookId);
      res.json(attrs);
    } catch (error) {
      console.error("Error fetching resource search attributes:", error);
      res.status(500).json({ error: "Failed to fetch resource search attributes" });
    }
  });

  app.put("/api/books/:bookId/search-attributes", async (req, res) => {
    try {
      const currentUser = await requireLocalAdmin(req, res);
      if (!currentUser) return;
      const bookId = parseInt(req.params.bookId);
      const book = await storage.getBook(bookId);
      if (!book) return res.status(404).json({ error: "Book not found" });

      const { attributeValueIds } = req.body;
      if (!Array.isArray(attributeValueIds)) {
        return res.status(400).json({ error: "attributeValueIds must be an array" });
      }

      await storage.setResourceSearchAttributes(bookId, attributeValueIds);
      const updated = await storage.getResourceSearchAttributes(bookId);
      logAudit(req, { category: 'CATALOG', action: 'SEARCH_ATTRS_UPDATED', targetType: 'book', targetId: String(bookId), details: { bookTitle: book.title, attributeCount: attributeValueIds.length } });
      res.json(updated);
    } catch (error) {
      console.error("Error updating resource search attributes:", error);
      res.status(500).json({ error: "Failed to update resource search attributes" });
    }
  });

  // Dashboard Stats API
  app.get("/api/stats/dashboard", async (req, res) => {
    try {
      const currentUser = await requireStaff(req, res);
      if (!currentUser) return;
      const libraryScope = await getLibraryScopeForStaff(currentUser);
      const [books, users, allCirculation] = await Promise.all([
        storage.getAllBooks(),
        storage.getAllUsers(),
        storage.getAllCirculation(),
      ]);

      let totalBooks: number;
      let availableBooks: number;
      let checkedOutBooks: number;
      let activeMembers: number;
      let circulation = allCirculation;

      if (libraryScope) {
        const copies = (await storage.getAllBookCopies()).filter(
          (copy) => copy.libraryId !== null && libraryScope.has(copy.libraryId),
        );
        const scopedBookIds = new Set(copies.map((copy) => copy.bookId));
        totalBooks = scopedBookIds.size;
        availableBooks = copies.filter((copy) => copy.status === "AVAILABLE").length;
        checkedOutBooks = copies.filter((copy) => copy.status === "CHECKED_OUT").length;
        circulation = allCirculation.filter(
          (record) => record.libraryId !== null && libraryScope.has(record.libraryId),
        );

        const memberships = (
          await Promise.all(Array.from(libraryScope).map((libraryId) => storage.getMembershipsByLibrary(libraryId)))
        ).flat();
        const now = new Date();
        const activeMemberIds = new Set(
          memberships
            .filter((membership) => membership.isActive && (!membership.expiresAt || membership.expiresAt > now))
            .map((membership) => membership.userId),
        );
        activeMembers = users.filter((user) => user.status === "ACTIVE" && activeMemberIds.has(user.id)).length;
      } else {
        totalBooks = books.length;
        availableBooks = books.filter((book) => book.status === "AVAILABLE").length;
        checkedOutBooks = books.filter((book) => book.status === "CHECKED_OUT").length;
        activeMembers = users.filter((user) => user.status === "ACTIVE").length;
      }

      const activeCirculation = circulation.filter(c => c.status === 'ACTIVE').length;
      
      const now = new Date();
      const overdueItems = circulation.filter(c => 
        c.status === 'ACTIVE' && c.dueDate < now
      ).length;
      
      const totalFines = circulation.reduce((sum, c) => sum + (c.fineAmount || 0), 0);
      
      res.json({
        totalBooks,
        availableBooks,
        checkedOutBooks,
        activeMembers,
        activeCirculation,
        overdueItems,
        totalFines
      });
    } catch (error) {
      console.error("Error fetching dashboard stats:", error);
      res.status(500).json({ error: "Failed to fetch dashboard statistics" });
    }
  });

  const emailConfigSchema = z.object({
    provider: z.string().min(1),
    smtpHost: z.string().min(1),
    smtpPort: z.string().min(1),
    smtpSecure: z.enum(["true", "false"]),
    smtpUser: z.string().min(1),
    smtpPass: z.string().min(1),
    smtpFrom: z.string().optional(),
  });

  app.get("/api/email-config", async (req, res) => {
    try {
      const currentUser = await requireLocalAdmin(req, res);
      if (!currentUser) return;

      const keys = ["smtp_provider", "smtp_host", "smtp_port", "smtp_secure", "smtp_user", "smtp_pass", "smtp_from"];
      const configs: Record<string, string> = {};
      for (const key of keys) {
        const config = await storage.getSystemConfig(key);
        if (config) {
          configs[key.replace("smtp_", "").replace("provider", "smtpProvider")] = 
            key === "smtp_pass" ? "••••••••" : config.value;
        }
      }

      const providerConfig = await storage.getSystemConfig("smtp_provider");
      const hostConfig = await storage.getSystemConfig("smtp_host");
      const portConfig = await storage.getSystemConfig("smtp_port");
      const secureConfig = await storage.getSystemConfig("smtp_secure");
      const userConfig = await storage.getSystemConfig("smtp_user");
      const passConfig = await storage.getSystemConfig("smtp_pass");
      const fromConfig = await storage.getSystemConfig("smtp_from");

      res.json({
        configured: !!hostConfig,
        provider: providerConfig?.value || "",
        smtpHost: hostConfig?.value || "",
        smtpPort: portConfig?.value || "",
        smtpSecure: secureConfig?.value || "true",
        smtpUser: userConfig?.value || "",
        smtpPass: passConfig ? "••••••••" : "",
        smtpFrom: fromConfig?.value || "",
      });
    } catch (error) {
      console.error("Error fetching email config:", error);
      res.status(500).json({ error: "Failed to fetch email configuration" });
    }
  });

  app.post("/api/email-config", async (req, res) => {
    try {
      const currentUser = await requireLocalAdmin(req, res);
      if (!currentUser) return;

      const validated = emailConfigSchema.parse(req.body);

      await storage.setSystemConfig({ key: "smtp_provider", value: validated.provider, category: "email", description: "Email provider name" });
      await storage.setSystemConfig({ key: "smtp_host", value: validated.smtpHost, category: "email", description: "SMTP server host" });
      await storage.setSystemConfig({ key: "smtp_port", value: validated.smtpPort, category: "email", description: "SMTP server port" });
      await storage.setSystemConfig({ key: "smtp_secure", value: validated.smtpSecure, category: "email", description: "Use TLS/SSL" });
      await storage.setSystemConfig({ key: "smtp_user", value: validated.smtpUser, category: "email", description: "SMTP username/email" });
      if (validated.smtpPass && validated.smtpPass !== "••••••••") {
        await storage.setSystemConfig({ key: "smtp_pass", value: validated.smtpPass, category: "email", description: "SMTP app password" });
      }
      await storage.setSystemConfig({ key: "smtp_from", value: validated.smtpFrom || validated.smtpUser, category: "email", description: "From email address" });

      await logAudit(req, {
        userId: currentUser.id,
        userName: currentUser.username,
        action: "Email configuration updated",
        category: "SYSTEM_CONFIG",
        status: "SUCCESS",
        details: { provider: validated.provider, smtpHost: validated.smtpHost },
      });

      res.json({ success: true, message: "Email configuration saved successfully" });
    } catch (error) {
      if (error instanceof z.ZodError) {
        return res.status(400).json({ error: fromZodError(error).message });
      }
      console.error("Error saving email config:", error);
      res.status(500).json({ error: "Failed to save email configuration" });
    }
  });

  app.post("/api/email-config/test", async (req, res) => {
    try {
      const currentUser = await requireLocalAdmin(req, res);
      if (!currentUser) return;

      const { testEmail } = req.body;
      if (!testEmail) {
        return res.status(400).json({ error: "Test email address is required" });
      }

      const hostConfig = await storage.getSystemConfig("smtp_host");
      const portConfig = await storage.getSystemConfig("smtp_port");
      const secureConfig = await storage.getSystemConfig("smtp_secure");
      const userConfig = await storage.getSystemConfig("smtp_user");
      const passConfig = await storage.getSystemConfig("smtp_pass");
      const fromConfig = await storage.getSystemConfig("smtp_from");

      if (!hostConfig || !portConfig || !userConfig || !passConfig) {
        return res.status(400).json({ error: "Email is not configured. Please save the configuration first." });
      }

      const transporter = nodemailer.createTransport({
        host: hostConfig.value,
        port: parseInt(portConfig.value),
        secure: secureConfig?.value === "true",
        auth: {
          user: userConfig.value,
          pass: passConfig.value,
        },
      });

      await transporter.verify();

      await transporter.sendMail({
        from: fromConfig?.value || userConfig.value,
        to: testEmail,
        subject: "LibraTech - Test Email",
        html: `
          <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
            <div style="background: #1e40af; color: white; padding: 20px; text-align: center;">
              <h1 style="margin: 0;">LibraTech</h1>
              <p style="margin: 5px 0 0; opacity: 0.9;">Library Management System</p>
            </div>
            <div style="padding: 30px; background: #f9fafb;">
              <h2 style="color: #1e40af;">Email Configuration Test</h2>
              <p>This is a test email from LibraTech to confirm that your email settings are working correctly.</p>
              <div style="background: white; border: 1px solid #e5e7eb; border-radius: 8px; padding: 16px; margin: 20px 0;">
                <p style="margin: 0;"><strong>Status:</strong> <span style="color: #16a34a;">✓ Email delivery successful</span></p>
                <p style="margin: 8px 0 0;"><strong>Sent at:</strong> ${new Date().toLocaleString()}</p>
              </div>
              <p style="color: #6b7280; font-size: 14px;">If you received this email, your SMTP settings are configured correctly.</p>
            </div>
            <div style="background: #e5e7eb; padding: 15px; text-align: center; font-size: 12px; color: #6b7280;">
              <p style="margin: 0;">This is an automated test email from LibraTech.</p>
            </div>
          </div>
        `,
      });

      await logAudit(req, {
        userId: currentUser.id,
        userName: currentUser.username,
        action: "Test email sent successfully",
        category: "SYSTEM_CONFIG",
        status: "SUCCESS",
        details: { testEmail },
      });

      res.json({ success: true, message: `Test email sent successfully to ${testEmail}` });
    } catch (error: any) {
      console.error("Email test failed:", error);

      let errorMessage = "Failed to send test email";
      if (error.code === "EAUTH") {
        errorMessage = "Authentication failed. Check your email and app password.";
      } else if (error.code === "ESOCKET" || error.code === "ECONNECTION") {
        errorMessage = "Could not connect to SMTP server. Check host and port settings.";
      } else if (error.code === "ETIMEDOUT") {
        errorMessage = "Connection timed out. Check your SMTP server settings.";
      } else if (error.responseCode === 535) {
        errorMessage = "Authentication failed. For Gmail/GWS, use an App Password instead of your account password.";
      } else if (error.message) {
        errorMessage = error.message;
      }

      res.status(400).json({ error: errorMessage });
    }
  });

  const notificationRouteSchema = z.object({
    channel: z.enum(["EMAIL", "WHATSAPP", "SMS"]),
    providerId: z.string().max(100),
    enabled: z.boolean(),
    templateId: z.string().max(200).optional(),
    language: z.string().max(50).optional(),
    subject: z.string().max(300).optional(),
    bodyTemplate: z.string().max(10000).optional(),
    valueKeys: z.array(z.string().max(100)).max(50),
    allowOverride: z.boolean(),
  });
  const notificationSetupSchema = z.object({
    providers: z.array(z.object({
      id: z.string().min(1).max(100),
      name: z.string().max(200),
      channel: z.enum(["EMAIL", "WHATSAPP", "SMS"]),
      provider: z.string().min(1).max(100),
      enabled: z.boolean(),
      settings: z.record(z.string(), z.string()).default({}),
      secrets: z.record(z.string(), z.string()).optional(),
    })).max(20),
    defaultProviders: z.object({
      EMAIL: z.string().optional(),
      WHATSAPP: z.string().optional(),
      SMS: z.string().optional(),
    }).default({}),
    events: z.array(z.object({
      id: z.string().min(1).max(100),
      label: z.string().max(200),
      description: z.string().max(500),
      enabled: z.boolean(),
      routes: z.array(notificationRouteSchema).max(5),
    })).max(50),
    allowErpUserNotifications: z.boolean().optional(),
  });

  const notificationOAuthProviderSchema = z.enum(["GOOGLE_GMAIL", "MICROSOFT_365", "META_WABA"]);

  app.get("/api/notifications/oauth/:provider/start", async (req, res) => {
    try {
      const currentUser = await requireLocalAdmin(req, res);
      if (!currentUser) return;
      const provider = notificationOAuthProviderSchema.parse(req.params.provider) as NotificationOAuthProvider;
      const state = createNotificationOAuthState(provider, currentUser.id);
      const redirectUri = `${getPublicOrigin(req)}/api/notifications/oauth/${provider}/callback`;
      res.cookie("notification_oauth_state", state, {
        httpOnly: true,
        sameSite: "lax",
        secure: req.headers["x-forwarded-proto"] === "https" || req.secure === true,
        maxAge: 10 * 60 * 1000,
      });
      res.redirect(getNotificationOAuthUrl(provider, redirectUri, state));
    } catch (error) {
      if (error instanceof z.ZodError) return res.status(400).json({ error: "Unsupported notification OAuth provider" });
      console.error("Error starting notification OAuth:", error);
      res.status(400).json({ error: error instanceof Error ? error.message : "Unable to start provider authorization" });
    }
  });

  app.get("/api/notifications/oauth/:provider/callback", async (req, res) => {
    const settingsUrl = `${getPublicOrigin(req)}/settings?section=notifications`;
    try {
      const provider = notificationOAuthProviderSchema.parse(req.params.provider) as NotificationOAuthProvider;
      const state = typeof req.query.state === "string" ? req.query.state : "";
      const code = typeof req.query.code === "string" ? req.query.code : "";
      const oauthError = typeof req.query.error_description === "string"
        ? req.query.error_description
        : typeof req.query.error === "string" ? req.query.error : "";
      const currentUser = await requireLocalAdmin(req, res);
      if (!currentUser) return;
      if (oauthError) throw new Error(oauthError);
      if (!state || !code || req.cookies?.notification_oauth_state !== state) {
        throw new Error("OAuth authorization could not be verified");
      }
      verifyNotificationOAuthState(state, provider, currentUser.id);
      await completeNotificationOAuth(
        storage,
        provider,
        code,
        `${getPublicOrigin(req)}/api/notifications/oauth/${provider}/callback`,
      );
      res.clearCookie("notification_oauth_state");
      res.redirect(`${settingsUrl}&notificationOAuth=success&provider=${provider}`);
    } catch (error) {
      res.clearCookie("notification_oauth_state");
      const message = error instanceof Error ? error.message : "Provider authorization failed";
      res.redirect(`${settingsUrl}&notificationOAuth=error&message=${encodeURIComponent(message.slice(0, 240))}`);
    }
  });

  app.post("/api/notifications/providers/:providerId/meta-configure", async (req, res) => {
    try {
      const currentUser = await requireLocalAdmin(req, res);
      if (!currentUser) return;
      const validated = z.object({
        wabaId: z.string().min(1).max(100),
        phoneNumberId: z.string().min(1).max(100),
      }).parse(req.body);
      await configureMetaWaba(storage, req.params.providerId, validated.wabaId, validated.phoneNumberId);
      res.json({ success: true, setup: toPublicNotificationSetup(await loadNotificationSetup(storage)) });
    } catch (error) {
      if (error instanceof z.ZodError) return res.status(400).json({ error: fromZodError(error).message });
      console.error("Error configuring Meta WhatsApp:", error);
      res.status(400).json({ error: error instanceof Error ? error.message : "Failed to configure Meta WhatsApp" });
    }
  });

  app.post("/api/notifications/providers/:providerId/meta-phones", async (req, res) => {
    try {
      const currentUser = await requireLocalAdmin(req, res);
      if (!currentUser) return;
      const validated = z.object({ wabaId: z.string().min(1).max(100) }).parse(req.body);
      await loadMetaWabaPhones(storage, req.params.providerId, validated.wabaId);
      res.json({ success: true, setup: toPublicNotificationSetup(await loadNotificationSetup(storage)) });
    } catch (error) {
      if (error instanceof z.ZodError) return res.status(400).json({ error: fromZodError(error).message });
      console.error("Error loading Meta WhatsApp phones:", error);
      res.status(400).json({ error: error instanceof Error ? error.message : "Failed to load WhatsApp phone numbers" });
    }
  });

  app.post("/api/notifications/providers/:providerId/meta-refresh", async (req, res) => {
    try {
      const currentUser = await requireLocalAdmin(req, res);
      if (!currentUser) return;
      await refreshMetaCatalog(storage, req.params.providerId);
      res.json({ success: true, setup: toPublicNotificationSetup(await loadNotificationSetup(storage)) });
    } catch (error) {
      console.error("Error refreshing Meta WhatsApp templates:", error);
      res.status(400).json({ error: error instanceof Error ? error.message : "Failed to refresh WhatsApp templates" });
    }
  });

  app.post("/api/notifications/providers/:providerId/verify", async (req, res) => {
    try {
      const currentUser = await requireLocalAdmin(req, res);
      if (!currentUser) return;
      const setup = await loadNotificationSetup(storage);
      const provider = setup.providers.find((item) => item.id === req.params.providerId);
      if (!provider) return res.status(404).json({ error: "Notification provider was not found" });
      const result = await verifyNotificationProvider(provider);
      await logAudit(req, {
        userId: currentUser.id,
        userName: currentUser.username,
        action: "Notification provider verified",
        category: "SYSTEM_CONFIG",
        status: "SUCCESS",
        details: { providerId: provider.id, provider: provider.provider },
      });
      res.json(result);
    } catch (error) {
      console.error("Error verifying notification provider:", error);
      res.status(400).json({ error: error instanceof Error ? error.message : "Provider verification failed" });
    }
  });

  app.post("/api/notifications/providers/:providerId/test", async (req, res) => {
    try {
      const currentUser = await requireLocalAdmin(req, res);
      if (!currentUser) return;
      const validated = z.object({
        recipient: z.string().min(1).max(320),
        templateId: z.string().max(200).optional(),
      }).parse(req.body);
      const setup = await loadNotificationSetup(storage);
      const provider = setup.providers.find((item) => item.id === req.params.providerId);
      if (!provider) return res.status(404).json({ error: "Notification provider was not found" });
      const result = await sendProviderTest(provider, validated.recipient, validated.templateId);
      await logAudit(req, {
        userId: currentUser.id,
        userName: currentUser.username,
        action: "Notification provider test sent",
        category: "SYSTEM_CONFIG",
        status: "SUCCESS",
        details: { providerId: provider.id, provider: provider.provider, channel: provider.channel },
      });
      res.json(result);
    } catch (error) {
      if (error instanceof z.ZodError) return res.status(400).json({ error: fromZodError(error).message });
      console.error("Error sending notification provider test:", error);
      res.status(400).json({ error: error instanceof Error ? error.message : "Provider test failed" });
    }
  });

  app.get("/api/notifications/setup", async (req, res) => {
    try {
      const currentUser = await requireLocalAdmin(req, res);
      if (!currentUser) return;
      const setup = await loadNotificationSetup(storage);
      res.json(toPublicNotificationSetup(setup));
    } catch (error) {
      console.error("Error loading notification setup:", error);
      res.status(500).json({ error: "Failed to load notification setup" });
    }
  });

  app.get("/api/notifications/policy", async (req, res) => {
    try {
      const currentUser = await requireLocalAdmin(req, res);
      if (!currentUser) return;
      const setup = await loadNotificationSetup(storage);
      res.json({ allowErpUserNotifications: setup.allowErpUserNotifications });
    } catch (error) {
      console.error("Error loading notification policy:", error);
      res.status(500).json({ error: "Failed to load notification policy" });
    }
  });

  app.put("/api/notifications/setup", async (req, res) => {
    try {
      const currentUser = await requireLocalAdmin(req, res);
      if (!currentUser) return;
      const parsedSetup = notificationSetupSchema.parse(req.body);
      const existingSetup = await loadNotificationSetup(storage);
      const setup = {
        ...parsedSetup,
        allowErpUserNotifications: parsedSetup.allowErpUserNotifications ?? existingSetup.allowErpUserNotifications,
      } as NotificationSetup;
      const providerIds = new Set(setup.providers.map((provider) => provider.id));
      for (const event of setup.events) {
        for (const route of event.routes) {
          if (route.providerId && !providerIds.has(route.providerId)) {
            return res.status(400).json({ error: `Unknown provider "${route.providerId}" in event ${event.id}` });
          }
        }
      }
      await saveNotificationSetup(storage, setup);
      await logAudit(req, {
        userId: currentUser.id,
        userName: currentUser.username,
        action: "Notification setup updated",
        category: "SYSTEM_CONFIG",
        status: "SUCCESS",
        details: {
          providerCount: setup.providers.length,
          eventCount: setup.events.length,
          enabledRoutes: setup.events.flatMap((event) => event.routes).filter((route) => route.enabled).length,
        },
      });
      res.json({ success: true, setup: toPublicNotificationSetup(await loadNotificationSetup(storage)) });
    } catch (error) {
      if (error instanceof z.ZodError) {
        return res.status(400).json({ error: fromZodError(error).message });
      }
      console.error("Error saving notification setup:", error);
      res.status(500).json({ error: "Failed to save notification setup" });
    }
  });

  app.post("/api/notifications/test", async (req, res) => {
    try {
      const currentUser = await requireLocalAdmin(req, res);
      if (!currentUser) return;
      const validated = z.object({
        eventId: z.string().min(1).max(100),
        channel: z.enum(["EMAIL", "WHATSAPP", "SMS"]).optional(),
        providerId: z.string().max(100).optional(),
        recipient: z.string().min(1).max(320),
        values: z.record(z.string(), z.union([z.string(), z.number()])),
        templateIdOverride: z.string().max(200).optional(),
      }).parse(req.body);
      const attempts = await emitNotification(storage, validated);
      await logAudit(req, {
        userId: currentUser.id,
        userName: currentUser.username,
        action: "Notification test sent",
        category: "SYSTEM_CONFIG",
        status: attempts.some((attempt) => attempt.status === "SENT") ? "SUCCESS" : "FAILURE",
        details: {
          eventId: validated.eventId,
          channel: validated.channel,
          providerId: validated.providerId,
          statuses: attempts.map((attempt) => ({ channel: attempt.channel, providerId: attempt.providerId, status: attempt.status })),
        },
      });
      res.json({ success: attempts.some((attempt) => attempt.status === "SENT"), attempts });
    } catch (error) {
      if (error instanceof z.ZodError) {
        return res.status(400).json({ error: fromZodError(error).message });
      }
      console.error("Error sending notification test:", error);
      res.status(400).json({ error: error instanceof Error ? error.message : "Failed to send notification test" });
    }
  });

  app.get("/api/notifications/history", async (req, res) => {
    try {
      const currentUser = await requireLocalAdmin(req, res);
      if (!currentUser) return;
      const parseDate = (value: unknown, endOfDay = false) => {
        if (typeof value !== "string" || !value) return undefined;
        const date = new Date(`${value}${endOfDay ? "T23:59:59.999Z" : "T00:00:00.000Z"}`);
        return Number.isNaN(date.getTime()) ? undefined : date;
      };
      const filters = {
        eventId: typeof req.query.eventId === "string" && req.query.eventId !== "ALL" ? req.query.eventId : undefined,
        channel: typeof req.query.channel === "string" && req.query.channel !== "ALL" ? req.query.channel as "EMAIL" | "WHATSAPP" | "SMS" : undefined,
        providerId: typeof req.query.providerId === "string" && req.query.providerId !== "ALL" ? req.query.providerId : undefined,
        status: typeof req.query.status === "string" && req.query.status !== "ALL" ? req.query.status as "SENT" | "FAILED" : undefined,
        startDate: parseDate(req.query.startDate),
        endDate: parseDate(req.query.endDate, true),
        limit: Math.min(Math.max(Number(req.query.limit) || 50, 1), 100),
        offset: Math.max(Number(req.query.offset) || 0, 0),
      };
      const history = await storage.getNotificationDeliveryHistory(filters);
      res.json(history);
    } catch (error) {
      console.error("Error loading notification delivery history");
      res.status(500).json({ error: "Failed to load notification delivery history" });
    }
  });

  app.post("/api/notifications/history/:attemptId/retry", async (req, res) => {
    try {
      const currentUser = await requireLocalAdmin(req, res);
      if (!currentUser) return;
      const attemptId = Number(req.params.attemptId);
      if (!Number.isInteger(attemptId) || attemptId <= 0) {
        return res.status(400).json({ error: "Invalid notification attempt ID" });
      }
      const attempt = await retryNotificationAttempt(storage, attemptId);
      await logAudit(req, {
        userId: currentUser.id,
        userName: currentUser.username,
        action: "Notification delivery retried",
        category: "SYSTEM_CONFIG",
        status: attempt.status === "SENT" ? "SUCCESS" : "FAILURE",
        details: { attemptId, channel: attempt.channel, providerId: attempt.providerId, status: attempt.status },
      });
      res.json({ success: attempt.status === "SENT", attempt });
    } catch (error) {
      console.error("Error retrying notification delivery");
      res.status(400).json({ error: error instanceof Error ? error.message : "Failed to retry notification delivery" });
    }
  });

  registerTransferRoutes(app, { requireStaff, requireLocalAdmin, requireLibraryAccess });
  registerReservationRoutes(app);
  registerErpExtraRoutes(app);
  registerDigitalResourceRoutes(app);
  registerLostDamagedRoutes(app);

  return httpServer;
}
