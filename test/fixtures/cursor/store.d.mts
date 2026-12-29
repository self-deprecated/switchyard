export type StoreOptions = { pending?: { id: string; name: string; args: any }[]; closed?: string[]; layout?: number; manifest?: number; archived?: boolean; title?: string };
export function grokSession(root: string, id: string, cwd: string, turns: readonly object[], o?: StoreOptions): string;
export function cursorStore(dir: string, turns: readonly object[], o?: StoreOptions): void;
