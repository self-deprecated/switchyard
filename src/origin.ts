export function originOf(brain: string): string {
  const u = new URL(brain);
  const protocol = u.protocol === "wss:" ? "https:" : u.protocol === "ws:" ? "http:" : u.protocol;
  return `${protocol}//${u.host}`;
}
