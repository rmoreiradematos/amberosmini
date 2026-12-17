/** True on the published host, which sets this before the process starts. */
export function isPublishedApp(): boolean {
  return (process.env.CURSOR_APP_ID?.trim() ?? "") !== "";
}
