export type ReadOptions = Readonly<{ signal?: AbortSignal }>;
export type MutationOptions = Readonly<{ idempotencyKey?: string; signal?: AbortSignal }>;
