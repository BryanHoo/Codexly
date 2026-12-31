export type ReadOptions = Readonly<{ signal?: AbortSignal }>;
export type ProjectFileReadOptions = ReadOptions & Readonly<{ taskId?: string | undefined }>;
export type MutationOptions = Readonly<{ idempotencyKey?: string; signal?: AbortSignal }>;
