import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
} from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

interface StoredNotice {
  filename: string;
  content: string;
  registration: string;
  modified: number;
}
export class NoticeRecords {
  readonly path: string;
  constructor(private readonly directory: string) {
    this.path = join(directory, "registrations.sqlite");
  }
  private access<T>(use: (db: DatabaseSync) => T) {
    mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    const dir = lstatSync(this.directory);
    if (!dir.isDirectory() || dir.uid !== process.getuid?.() || (dir.mode & 0o022) !== 0)
      throw new Error("Expected host-owned notice directory");
    const fd = openSync(
      this.path,
      constants.O_NOFOLLOW | constants.O_RDWR | constants.O_CREAT | constants.O_NONBLOCK,
      0o600,
    );
    try {
      const file = fstatSync(fd);
      if (!file.isFile() || file.uid !== dir.uid || file.nlink !== 1 || (file.mode & 0o077) !== 0)
        throw new Error("Expected private notice database");
      const db = new DatabaseSync(this.path);
      try {
        db.exec(
          "CREATE TABLE IF NOT EXISTS notices(filename TEXT PRIMARY KEY,content TEXT NOT NULL,registration TEXT NOT NULL,modified INTEGER NOT NULL)",
        );
        return use(db);
      } finally {
        db.close();
      }
    } finally {
      closeSync(fd);
    }
  }
  list() {
    if (!existsSync(this.path)) return [];
    return this.access((db) =>
      db
        .prepare("SELECT * FROM notices")
        .all()
        .map((row) => this.row(row)),
    );
  }
  read(name: string) {
    if (!existsSync(this.path)) return undefined;
    return this.access((db) => {
      const row = db.prepare("SELECT * FROM notices WHERE filename=?").get(name);
      return row && this.row(row);
    });
  }
  private row(row: Record<string, unknown>): StoredNotice {
    return {
      filename: String(row.filename),
      content: String(row.content),
      registration: String(row.registration),
      modified: Number(row.modified),
    };
  }
  put(record: StoredNotice, action: "update" | "migrate" | "create") {
    this.access((db) => {
      if (action === "update") {
        if (
          !db
            .prepare("UPDATE notices SET content=?,registration=?,modified=? WHERE filename=?")
            .run(record.content, record.registration, record.modified, record.filename).changes
        )
          throw new Error(`Event ${record.filename} not found in the current office`);
        return;
      }
      const sql = action === "migrate" ? "INSERT OR REPLACE" : "INSERT OR IGNORE";
      if (
        !db
          .prepare(`${sql} INTO notices VALUES (?,?,?,?)`)
          .run(record.filename, record.content, record.registration, record.modified).changes
      )
        throw new Error(`Event ${record.filename} already exists`);
    });
  }
  remove(name: string, registration: string) {
    if (existsSync(this.path))
      this.access((db) =>
        db
          .prepare("DELETE FROM notices WHERE filename=? AND registration=?")
          .run(name, registration),
      );
  }
}
