# WorkSync

Engineering Team Collaboration and Project Intelligence Platform.

A multi-tenant platform combining project management, real-time collaborative documents, team chat, sprints, GitHub integration, workflow automation, analytics and AI insights.

**Status:** Phase 3 complete (backend foundation + frontend shell with working sign-up, sign-in and profile). See [docs/IMPLEMENTATION_STATUS.md](docs/IMPLEMENTATION_STATUS.md).

## Documentation

- [Roadmap](docs/PROJECT_ROADMAP.md)
- [Architecture](docs/ARCHITECTURE.md)
- [Database design](docs/DATABASE_DESIGN.md)
- [Decisions](docs/DECISIONS.md)
- [Setup guide](docs/SETUP_GUIDE.md)

## Quick start

Requires Node.js 22+, Git and Docker Desktop. Full instructions (including generating your own `JWT_ACCESS_SECRET`) are in the [setup guide](docs/SETUP_GUIDE.md).

```powershell
npm install
copy .env.example .env
docker compose up -d
npm run build:packages
npm run db:migrate
npm run dev
```

Then open http://localhost:5173.
