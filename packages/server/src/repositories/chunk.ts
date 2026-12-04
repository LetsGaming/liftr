/** SQLite limits the bound variables of one statement, so a long track needs several inserts. */
const INSERT_CHUNK_ROWS = 1000;

export function insertChunks<T>(rows: T[]): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < rows.length; i += INSERT_CHUNK_ROWS) chunks.push(rows.slice(i, i + INSERT_CHUNK_ROWS));
  return chunks;
}
