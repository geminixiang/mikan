import { fields, match, page, plan, positive, record, refused, text } from "./read-contract.js";

// Host-selected catalog objects, not an API for enumerating projects, databases or cards.
export function datasetReads(projectId: string, datasetId: string, tableId: string) {
  match(projectId, /^[a-z][a-z0-9-]{4,28}[a-z0-9]$/);
  for (const s of [datasetId, tableId]) match(s, /^[a-zA-Z_][a-zA-Z0-9_]{0,127}$/);
  return {
    datasets(meta: unknown, input: unknown) {
      fields(input);
      return plan("google_bigquery.list_datasets", meta, { projectId, maxResults: 50 }, (r) => ({
        datasets: page(r.datasets, (v) => {
          if (v.projectId !== projectId) return refused();
          return v.datasetId === datasetId ? datasetId : null;
        }).filter((x) => x !== null),
      }));
    },
    tables(meta: unknown, input: unknown) {
      fields(input);
      return plan(
        "google_bigquery.list_tables",
        meta,
        { projectId, datasetId, maxResults: 50 },
        (r) => ({
          tables: page(r.tables, (v) => {
            if (v.projectId !== projectId || v.datasetId !== datasetId) return refused();
            return v.tableId === tableId ? tableId : null;
          }).filter((x) => x !== null),
        }),
      );
    },
  };
}
export function savedCardMetadata(
  id: number,
  collection: number,
  database: number,
  revision: string,
) {
  for (const n of [id, collection, database]) positive(n);
  match(revision, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?Z$/);
  function card(v: Record<string, unknown>) {
    if (
      v.id !== id ||
      v.collection_id !== collection ||
      v.database_id !== database ||
      v.updated_at !== revision
    )
      return refused();
    return { id, title: text(v.name), revision };
  }
  return {
    get(meta: unknown, input: unknown) {
      fields(input);
      return plan("metabase.get_card", meta, { id }, (r) => card(record(r.card)));
    },
    list(meta: unknown, input: unknown) {
      fields(input);
      return plan("metabase.list_cards", meta, {}, (r) => ({
        cards: page(r.cards, (v) => (v.id === id ? card(v) : null)).filter((x) => x !== null),
      }));
    },
  };
}
