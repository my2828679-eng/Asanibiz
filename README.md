# AsaniBiz

AsaniBiz is the existing React 19 + Vite application with a Cloudflare Workers production runtime, D1 database, R2 document storage, and Workers AI integration. This repository preserves the current application and its data-migration assets; it is not a replacement or rebuild.

## Requirements

- Node.js 22+
- npm
- A Cloudflare account and Wrangler authentication

## Local development

```bash
npm install
cp .env.example .env
npm run dev
```

## Quality checks

```bash
npm run lint
npm run build
npm run db:audit
npm run db:verify-migrations
```

## Cloudflare deployment

Follow [DEPLOYMENT.md](./DEPLOYMENT.md) in order. Before deploying, create the D1 database and R2 buckets, replace the D1 `database_id` in `wrangler.toml`, and set the required Worker secrets. Do not upload local SQLite files or backups to GitHub; migrate the data to D1 using the documented export/import procedure.

## Data safety

The local SQLite database and its backups are intentionally retained in this archive for migration and recovery. They are excluded from Git commits by `.gitignore`. Keep an independent copy before performing any migration or restore.
