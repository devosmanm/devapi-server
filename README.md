# DevAPI Studio: server

Express + Prisma + PostgreSQL API. Copy `.env.example` to `.env` and fill it in (never commit `.env`).

```
npm install
npm run db:migrate   # applies the migrations to the database in DATABASE_URL
npm run dev          # http://localhost:3001
npm test             # needs a reachable test database in DATABASE_URL
npm run build && npm start
```

Production: set `NODE_ENV=production`, `APP_ORIGIN` (the public address of the client), `DATABASE_URL` and `ENCRYPTION_KEY`. Sending requests to other servers stays off in production unless `EXECUTION_ENABLED` is set; see `docs` in the main project before turning it on.
