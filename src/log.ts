export function log(message: string, error?: unknown): void {
  const line = `${new Date().toISOString()} ${message}`;
  if (error === undefined) console.log(line);
  else console.error(line, error);
}
