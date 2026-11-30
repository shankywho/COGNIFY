-- Search indexes Prisma cannot express in schema.prisma.
-- Requires the pgvector extension (created in the previous migration).

-- Approximate nearest-neighbour index for cosine distance (<=>) on 1536-dim embeddings.
CREATE INDEX IF NOT EXISTS "embedding_hnsw_cosine_idx"
ON "Embedding" USING hnsw ("embedding" vector_cosine_ops)
WITH (m = 16, ef_construction = 64);

-- Full-text index used by the lexical half of hybrid retrieval:
-- to_tsvector('english', content) @@ plainto_tsquery('english', $query)
CREATE INDEX IF NOT EXISTS "embedding_content_gin_idx"
ON "Embedding" USING gin (to_tsvector('english', "content"));
