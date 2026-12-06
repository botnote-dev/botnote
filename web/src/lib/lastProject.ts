const KEY = "botnote.quickCreate.project";

/** The project the last thing was created in, so Quick create can offer it again. */
export function lastProjectId(): string | null {
  try {
    return window.localStorage.getItem(KEY);
  } catch {
    return null;
  }
}

export function rememberProjectId(id: string): void {
  try {
    window.localStorage.setItem(KEY, id);
  } catch {
    // Private mode or a full quota: the next Quick create just starts without a project.
  }
}
