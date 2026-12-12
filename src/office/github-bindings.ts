import { closeSync, constants, fstatSync, lstatSync, openSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

export interface GithubBinding {
  conversation: string;
  login: string;
}
export function githubBindings<T>(
  dir: string,
  operate: (db: DatabaseSync) => T,
  legacy: () => GithubBinding[],
): T {
  const path = join(dir, "github.sqlite");
  const fd = openSync(
    path,
    constants.O_NOFOLLOW | constants.O_NONBLOCK | constants.O_CREAT | constants.O_RDWR,
    0o600,
  );
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.uid !== process.getuid?.() || st.mode & 0o077 || st.nlink !== 1)
      throw new Error("Unsafe GitHub binding database");
    const db = new DatabaseSync(path);
    try {
      if (lstatSync(path).ino !== st.ino) throw new Error("Changed GitHub binding database");
      db.exec("BEGIN IMMEDIATE");
      if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name='bindings'").get()) {
        db.exec("CREATE TABLE bindings(conversation TEXT PRIMARY KEY, login TEXT NOT NULL) STRICT");
        const insert = db.prepare("INSERT INTO bindings VALUES (?,?)");
        for (const row of legacy()) insert.run(row.conversation, row.login);
      }
      if (
        !db.prepare("SELECT 1 FROM pragma_table_info('bindings') WHERE name='installation'").get()
      )
        db.exec("ALTER TABLE bindings ADD COLUMN installation INTEGER");
      const result = operate(db);
      db.exec("COMMIT");
      return result;
    } finally {
      db.close();
    }
  } finally {
    closeSync(fd);
  }
}
