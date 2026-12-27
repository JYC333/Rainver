import { z } from "zod";

/**
 * Shared files (ADR 0041). A file is always addressed through a use, never by
 * its version, content or location, and nothing here says that content was
 * already stored.
 */
const IdSchema = z.string().min(1).max(36);

export const FileUseKindSchema = z.enum(["source_item", "project_document", "note_attachment"]);
export type FileUseKind = z.infer<typeof FileUseKindSchema>;

export const FileUseRefSchema = z.object({ kind: FileUseKindSchema, id: IdSchema }).strict();
export type FileUseRef = z.infer<typeof FileUseRefSchema>;

/** Bytes per request that a client sends, and the most the server takes in one. */
export const FILE_UPLOAD_CHUNK_BYTES = 8 * 1024 * 1024;
export const FILE_UPLOAD_MAX_REQUEST_BYTES = 16 * 1024 * 1024;

const PersonalReadingTargetSchema = z.object({ kind: z.literal("reading"), project_id: z.null() }).strict();
const ProjectReadingTargetSchema = z.object({
  kind: z.literal("reading"),
  project_id: IdSchema,
  visibility: z.enum(["private", "space_shared"]).default("space_shared"),
}).strict();
const ProjectDocumentTargetSchema = z.object({ kind: z.literal("project_document"), project_id: IdSchema }).strict();

/** Where a file goes. Only a Project's Reading can be shared at once; the other places are private to the person. */
export const FileTargetSchema = z.union([PersonalReadingTargetSchema, ProjectReadingTargetSchema, ProjectDocumentTargetSchema]);
export type FileTarget = z.infer<typeof FileTargetSchema>;

/** A place in a Project. A copy from another Space goes only there. */
export const ProjectFileTargetSchema = z.union([ProjectReadingTargetSchema, ProjectDocumentTargetSchema]);

export const FileResolutionSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("new_file") }).strict(),
  z.object({ kind: z.literal("new_version"), use: FileUseRefSchema }).strict(),
  z.object({ kind: z.literal("use_existing"), use: FileUseRefSchema }).strict(),
]);
export type FileResolution = z.infer<typeof FileResolutionSchema>;

const ImportUrlSchema = z.string().trim().min(1).max(4000)
  .refine((value) => URL.canParse(value) && ["http:", "https:"].includes(new URL(value).protocol), { message: "url must be an http or https address" });
const FileNameSchema = z.string().trim().min(1).max(512).regex(/^\P{Cc}+$/u);

export const FileReceiptSchema = z.object({
  file_id: IdSchema,
  version_id: IdSchema,
  ordinal: z.number().int().min(1),
  use: FileUseRefSchema,
  open_path: z.string().min(1),
}).strict();
export type FileReceipt = z.infer<typeof FileReceiptSchema>;

export const FileUploadStateSchema = z.object({
  upload_id: IdSchema,
  state: z.enum(["receiving", "verifying", "received", "committed", "cancelled", "failed", "expired"]),
  file_name: z.string(),
  /** Null while nobody has said how large a file from an address is. */
  byte_size: z.number().int().min(1).nullable(),
  received_bytes: z.number().int().min(0),
  /** Detected from the bytes; null until the upload was verified. */
  media_type: z.string().nullable(),
  failure_code: z.string().nullable(),
  expires_at: z.string(),
  /** Set after commit, while the person can still open the result. */
  receipt: FileReceiptSchema.nullable(),
}).strict();
export type FileUploadState = z.infer<typeof FileUploadStateSchema>;

/** One place that shows a file, as the reader may see it. `open_path` opens the newest version there. */
export const FileUseLabelSchema = z.object({
  use: FileUseRefSchema,
  title: z.string(),
  visibility: z.string(),
  access_level: z.string(),
  open_path: z.string().min(1),
  /** Whether the reader may take the file away from this place and take part in deciding a new version. */
  can_manage: z.boolean(),
}).strict();
export type FileUseLabel = z.infer<typeof FileUseLabelSchema>;

export const FileOriginSchema = z.object({
  kind: z.enum(["upload", "link", "run_output", "copy", "existing"]),
  url: z.string().nullable(),
  run_id: IdSchema.nullable(),
}).strict();

export const FileEntrySchema = z.object({
  file_id: IdSchema,
  title: z.string(),
  file_name: z.string(),
  /** Null until an original from before files has been verified. */
  media_type: z.string().nullable(),
  byte_size: z.number().int().min(0).nullable(),
  version_count: z.number().int().min(1),
  added_at: z.string(),
  added_by_user_id: IdSchema.nullable(),
  origin: FileOriginSchema,
  /** Only the places the reader can open. */
  uses: z.array(FileUseLabelSchema),
  /** Whether the reader may manage every place, including any they cannot open. */
  can_manage: z.boolean(),
}).strict();
export type FileEntry = z.infer<typeof FileEntrySchema>;

export const FileVersionEntrySchema = z.object({
  version_id: IdSchema,
  ordinal: z.number().int().min(1),
  file_name: z.string(),
  media_type: z.string().nullable(),
  byte_size: z.number().int().min(0).nullable(),
  added_at: z.string(),
  added_by_user_id: IdSchema.nullable(),
  origin: FileOriginSchema,
  /** Opens exactly this version. Null in the recycle bin. */
  open_path: z.string().min(1).nullable(),
}).strict();

export const FileDetailSchema = FileEntrySchema.extend({
  /** Newest first, only the versions the reader can open or bring back. */
  versions: z.array(FileVersionEntrySchema).min(1),
  trashed_at: z.string().nullable(),
  purge_after: z.string().nullable(),
  can_restore: z.boolean(),
}).strict();
export type FileDetail = z.infer<typeof FileDetailSchema>;

export const FileMatchSchema = z.object({
  relation: z.enum(["same_content", "same_name"]),
  use: FileUseRefSchema,
  title: z.string(),
  /** Every place that shows the file and that the person can open. A new version appears at each of them. */
  uses: z.array(FileUseLabelSchema).min(1),
  /** Whether the person may give the file a new version: they manage every place, including any they cannot open. */
  can_version: z.boolean(),
}).strict();
export type FileMatch = z.infer<typeof FileMatchSchema>;

/** A place of a file on the storage page. The label and address only where the person can open it. */
export const StoredFilePlaceSchema = z.object({
  kind: FileUseKindSchema,
  label: z.string().nullable(),
  open_path: z.string().min(1).nullable(),
  can_remove: z.boolean(),
}).strict();
export type StoredFilePlace = z.infer<typeof StoredFilePlaceSchema>;

/** A file with at least one version charged to the person, in whatever Space it is. */
export const StoredFileSchema = z.object({
  file_id: IdSchema,
  space_id: IdSchema,
  /** Null when the person is no longer a member there; then they read and change nothing of the file. */
  space_name: z.string().nullable(),
  /** Null when the person can neither open the file nor bring it back. */
  title: z.string().nullable(),
  /** Of the versions charged to the person, equal content once. Content of several files counts once in the total. */
  charged_bytes: z.number().int().min(0),
  /** The versions charged to the person. */
  version_count: z.number().int().min(1),
  media_type: z.string().nullable(),
  uses: z.array(StoredFilePlaceSchema),
  trashed_at: z.string().nullable(),
  purge_after: z.string().nullable(),
  can_restore: z.boolean(),
  can_purge: z.boolean(),
}).strict();
export type StoredFile = z.infer<typeof StoredFileSchema>;

/**
 * What a person's files take, across Spaces. `used_bytes` is made of their
 * current versions, what only older versions hold and what only the recycle
 * bin holds; `reserved_bytes` of unfinished uploads comes on top.
 */
export const FileStorageUsageSchema = z.object({
  quota_bytes: z.number().int().min(0),
  used_bytes: z.number().int().min(0),
  older_versions_bytes: z.number().int().min(0),
  recycle_bin_bytes: z.number().int().min(0),
  reserved_bytes: z.number().int().min(0),
  unfinished_uploads: z.number().int().min(0),
  /** The Spaces of the person's whole recycle bin: `file.purge` empties it in one Space at a time. */
  recycle_bin_space_ids: z.array(IdSchema),
  files: z.array(StoredFileSchema),
  next_cursor: z.string().nullable(),
}).strict();
export type FileStorageUsage = z.infer<typeof FileStorageUsageSchema>;

/** One person as the instance admin sees them here: sums, never a file or a place. */
export const StorageAccountSchema = z.object({
  user_id: IdSchema,
  display_name: z.string(),
  email: z.string(),
  quota_bytes: z.number().int().min(0),
  is_default_quota: z.boolean(),
  used_bytes: z.number().int().min(0),
  recycle_bin_bytes: z.number().int().min(0),
  file_count: z.number().int().min(0),
}).strict();
export type StorageAccount = z.infer<typeof StorageAccountSchema>;

/** The one Proposal of files (`file.share.propose`): the instructing person's own card. */
export const FILE_SHARE_PROPOSAL = "file_share";
export const FileShareProposalPayloadSchema = z.object({
  proposal_type: z.literal(FILE_SHARE_PROPOSAL),
  action_id: z.literal("file.share.propose"),
  file_id: IdSchema,
  /** Accepting shares this version or nothing. */
  version_id: IdSchema,
  project_id: IdSchema,
  project_name: z.string().max(300),
  title: z.string().max(2000),
  file_name: z.string().max(1024),
}).strict();
export type FileShareProposalPayload = z.infer<typeof FileShareProposalPayloadSchema>;
/** What the card shows its owner. */
export const FileShareCardSchema = FileShareProposalPayloadSchema.pick({ project_name: true, title: true, file_name: true });
export type FileShareCard = z.infer<typeof FileShareCardSchema>;

export const FILE_LIST_PAGE = 50;
/** Files one purge of a whole recycle bin takes at most; the caller asks again while there are more. */
export const FILE_PURGE_BATCH = 50;
const CursorSchema = z.string().min(1).max(200);
const TitleSchema = z.string().trim().min(1).max(512).regex(/^\P{Cc}+$/u);

export const FILE_OPERATION_SCHEMAS = {
  "file.upload.begin": {
    input: z.object({
      file_name: FileNameSchema,
      byte_size: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
      target: FileTargetSchema,
    }).strict(),
    output: z.object({
      upload_id: IdSchema,
      upload_path: z.string().min(1),
      chunk_bytes: z.number().int().min(1),
      expires_at: z.string(),
    }).strict(),
  },
  "file.upload.commit": {
    input: z.object({
      upload_id: IdSchema,
      target: FileTargetSchema,
      title: TitleSchema.optional(),
      resolution: FileResolutionSchema,
    }).strict(),
    output: FileReceiptSchema,
  },
  "file.upload.cancel": {
    input: z.object({ upload_id: IdSchema }).strict(),
    output: z.object({ upload_id: IdSchema, state: z.literal("cancelled") }).strict(),
  },
  "file.upload.matches": {
    input: z.object({ upload_ids: z.array(IdSchema).min(1).max(100), target: FileTargetSchema }).strict(),
    output: z.object({
      uploads: z.array(z.object({ upload_id: IdSchema, matches: z.array(FileMatchSchema) }).strict()),
    }).strict(),
  },
  "file.import": {
    /** The PDF at an address, or the stored file of an Artifact the person can read. */
    input: z.object({
      from: z.union([z.object({ url: ImportUrlSchema }).strict(), z.object({ artifact_id: IdSchema }).strict()]),
      target: FileTargetSchema,
      title: TitleSchema.optional(),
    }).strict(),
    /**
     * The server fetches it and gives it its place; `state_path` tells how far it is. It stays `received` where the target
     * already holds a file of the same content or name: then the person decides with `file.upload.commit`.
     */
    output: z.object({ upload_id: IdSchema, state_path: z.string().min(1), state: z.literal("receiving") }).strict(),
  },
  "file.list": {
    input: z.object({
      scope: z.union([z.literal("mine"), z.object({ project_id: IdSchema }).strict()]),
      /** A media type, or a family of them: `application/pdf`, `image`. */
      media: z.string().regex(/^[a-z]+(\/[a-z0-9.+-]+)?$/).max(128).optional(),
      q: z.string().trim().min(1).max(200).optional(),
      cursor: z.string().min(1).max(200).optional(),
    }).strict(),
    /** A page can be short and still have a next one. */
    output: z.object({ files: z.array(FileEntrySchema).max(FILE_LIST_PAGE), next_cursor: z.string().nullable() }).strict(),
  },
  "file.get": {
    input: z.object({ file_id: IdSchema }).strict(),
    output: FileDetailSchema,
  },
  "file.add": {
    input: z.object({ file_id: IdSchema, target: FileTargetSchema }).strict(),
    output: FileReceiptSchema,
  },
  "file.share.propose": {
    input: z.object({ file_id: IdSchema, project_id: IdSchema.describe("The Project of this conversation.") }).strict(),
    output: z.object({ proposal_id: IdSchema, state: z.literal("pending"), explanation: z.string().max(600) }).strict(),
  },
  "file.copy_to_space": {
    input: z.object({ file_id: IdSchema, target_space_id: IdSchema, target: ProjectFileTargetSchema }).strict(),
    /** The copy is under way; its state and receipt are read at `state_path` in the target Space. */
    output: z.object({ upload_id: IdSchema, target_space_id: IdSchema, state_path: z.string().min(1), state: z.literal("receiving") }).strict(),
  },
  "file.use.remove": {
    /** One place, or every place of a file that the person may manage. */
    input: z.union([z.object({ use: FileUseRefSchema }).strict(), z.object({ file_id: IdSchema }).strict()]),
    output: z.object({
      file_id: IdSchema,
      /** Whether no place was left, so that the file went to the recycle bin until `purge_after`. */
      trashed: z.boolean(),
      purge_after: z.string().nullable(),
      /** The places that still show the file, named only where the person can open it. */
      kept: z.array(z.object({ kind: FileUseKindSchema, label: z.string().nullable() }).strict()),
    }).strict(),
  },
  "file.restore": {
    input: z.object({ file_id: IdSchema }).strict(),
    output: z.object({ file_id: IdSchema, uses: z.array(FileUseRefSchema).min(1) }).strict(),
  },
  "file.purge": {
    /** One file of the recycle bin, or every one in this Space that the person pays for and may manage. `more`: there are others, or may be, also when nothing was purged. */
    input: z.union([z.object({ file_id: IdSchema }).strict(), z.object({ all: z.literal(true) }).strict()]),
    output: z.object({ purged: z.number().int().min(0).max(FILE_PURGE_BATCH), more: z.boolean() }).strict(),
  },
  "file.storage.usage": {
    input: z.object({ view: z.enum(["files", "recycle_bin"]).default("files"), cursor: CursorSchema.optional() }).strict(),
    output: FileStorageUsageSchema,
  },
  "file.storage.accounts": {
    input: z.object({ q: z.string().trim().min(1).max(200).optional(), cursor: CursorSchema.optional() }).strict(),
    output: z.object({ default_quota_bytes: z.number().int().min(0), accounts: z.array(StorageAccountSchema).max(FILE_LIST_PAGE), next_cursor: z.string().nullable() }).strict(),
  },
  "file.storage.quota.set": {
    /** Null returns the person to the instance's default. */
    input: z.object({ user_id: IdSchema, quota_bytes: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).nullable() }).strict(),
    output: StorageAccountSchema,
  },
} as const;
