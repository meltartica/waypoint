# Waypoint - Complete Tech Stack

**Project**: Fast, multi-provider LLM proxy with token optimization, format translation, and web dashboard  
**Architecture**: Docker-based microservices (API + Frontend + CLI)  
**Target**: Developers using Cursor, Claude Code, Cline, RooCode  

---

## 1. FRONTEND (Dashboard)

### Core Framework
- **Vite** `5.0.0+` - Lightning-fast build tool & dev server
  - Why: <100ms HMR, 2-3s build, perfect for SPA dashboards, 50% smaller bundle
- **React** `19.0.0+` - UI library
- **TypeScript** `5.3.0+` - Type safety end-to-end
- **@vitejs/plugin-react** `4.2.0` - React Fast Refresh plugin

### State Management
- **@reduxjs/toolkit** `1.9.7` - Redux state management (token tracking, accounts, cache)
- **react-redux** `8.1.3` - React-Redux bindings
- **redux-persist** `6.0.0` - Persist state to localStorage (for offline mode)

### UI & Styling
- **TailwindCSS** `3.4.0` - Utility-first CSS framework
- **shadcn/ui** `0.8.0` - Pre-built component library (Button, Card, Modal, etc.)
  - Dependencies: `@radix-ui/*` (all components)
- **lucide-react** `0.294.0` - Icon library (fast, lightweight SVGs)
- **clsx** `2.0.0` - Conditional className utility

### Data Fetching & Sync
- **@tanstack/react-query** `5.28.0` (TanStack Query) - Server state management, caching, auto-refresh
  - Handles real-time token updates, API polling
- **axios** `1.6.0` - HTTP client (better error handling than fetch)
- **vite-plugin-api-routes** (optional) - Mock API endpoints in dev if needed

### Real-time & WebSocket
- **Socket.io-client** `4.7.0` - Real-time streaming for token usage, status updates
  - Alternative: Server-Sent Events (SSE) if WebSocket too heavy

### Forms & Validation
- **react-hook-form** `7.48.0` - Lightweight form state
- **zod** `3.22.4` - Schema validation (TypeScript-native)

### Charts & Visualization
- **recharts** `2.10.0` - React charts (token usage graphs, cost breakdown)
- **framer-motion** `10.16.0` - Smooth animations (dashboard transitions)

### Development Tools
- **ESLint** `8.50.0` - Code linting
- **Prettier** `3.0.0` - Code formatting
- **vite-plugin-visualizer** `0.10.0` - Visualize bundle size

### Build & Optimization
- **rollup** (built-in to Vite) - Module bundler
- **esbuild** (built-in to Vite) - Fast JS/TS transpilation
- **postcss** `8.4.0` - CSS processing
- **autoprefixer** `10.4.0` - CSS vendor prefixes

---

## 2. BACKEND (API)

### Core Framework
- **Hono** `4.0.0+` - Lightweight web framework (10x faster than Express)
  - Why: Edge-compatible, streaming support, minimal overhead
  - Alternative: Fastify `4.25.0` if more ecosystem needed

### Runtime & Node
- **Node.js** `20.10.0+` - LTS runtime
- **TypeScript** `5.3.0+` - Type-safe backend

### Database
- **PostgreSQL** `16` - Primary relational database
  - multi-account data, API keys, usage logs, configurations
- **Prisma** `5.7.0` - ORM (type-safe queries, auto-migrations)
  - Why: Best TypeScript support, auto-generated types

### Caching & Rate Limiting
- **Redis** `7.0+` - In-memory cache, rate limiting, exponential backoff state
- **redis** `4.6.0` - Node.js Redis client
- **ioredis** `5.3.0` - Alternative Redis client (better for clustering)

### LLM Provider SDKs
- **@anthropic-ai/sdk** `0.20.0+` - Claude API client
- **openai** `4.26.0` - OpenAI API client
- **@google/generative-ai** `0.3.0` - Google Gemini client
- **ollama** `0.1.0` - Ollama local LLM client

### Format Translation & Adapters
- **js-tiktoken** `1.0.7` - Token counting (OpenAI's tokenizer)
  - For accurate token tracking across models
- **yaml** `1.13.1` - Parse YAML configs (for user rules)
- **dotenv** `16.3.1` - Environment variable management

### Token Optimization
- **Terse** (custom integration) - Token compression via prompts
  - Strip filler words, keep facts (~20-65% savings)

### Middleware & Auth
- **jsonwebtoken** `9.1.0` - JWT token generation/verification
- **bcrypt** `5.1.1` - Password hashing
- **cors** `2.8.5` - CORS middleware

### Streaming & Real-time
- **node-sse** `0.0.1` - Server-Sent Events (for streaming responses)
- **ws** `8.14.0` - WebSocket support (optional, for real-time updates)

### Request Handling
- **axios** `1.6.0` - HTTP client for provider requests
- **zod** `3.22.4` - Request/response validation

### Monitoring & Logging
- **winston** `3.11.0` - Structured logging
- **@sentry/node** `7.80.0` - Error tracking
- **pino** `8.17.0` - Alternative lightweight logger

### Testing
- **Jest** `29.7.0` - Test framework
- **@types/jest** `29.5.8` - TypeScript types
- **supertest** `6.3.3` - HTTP request testing
- **ts-jest** `29.1.1` - TypeScript support for Jest

---

## 3. CLI (Command Line Tool)

### CLI Framework
- **commander.js** `11.1.0` - CLI argument parsing
  - Why: Simple, readable, perfect for small CLIs
- **Alternative**: **yargs** `17.7.2` - More complex CLI needs
- **Alternative**: **oclif** `4.0.0` - Enterprise-grade CLI

### File System & Utils
- **fs-extra** `11.1.1` - Enhanced fs operations (copy, remove, etc.)
- **chalk** `5.3.0` - Colored terminal output
- **ora** `8.0.1` - Spinner/loading indicators
- **inquirer** `9.2.10` - Interactive CLI prompts (account selection, API key setup)

### API Client
- **axios** `1.6.0` - HTTP requests to Waypoint API

### Environment
- **dotenv** `16.3.1` - Load .env for CLI auth tokens

### Configuration
- **cosmiconfig** `8.3.6` - Find and load config files (.waypoint.json, .waypoint.js)

---

## 4. SHARED PACKAGES

### Type Definitions
- **TypeScript** `5.3.0+`
- Custom types in `packages/types/`:
  ```
  - LLMRequest
  - LLMResponse
  - Provider (OpenAI | Claude | Gemini | Ollama)
  - Account
  - TokenMetrics
  - FailoverConfig
  ```

### Format Adapters
- **packages/adapters/**:
  - `openai-adapter.ts` - Normalize OpenAI format
  - `claude-adapter.ts` - Normalize Claude format
  - `gemini-adapter.ts` - Normalize Gemini format
  - `ollama-adapter.ts` - Normalize Ollama format
  - `Terse.ts` - Token compression
  - `token-counter.ts` - js-tiktoken wrapper

### Utilities
- **packages/utils/**:
  - `exponential-backoff.ts` - Retry logic
  - `rate-limiter.ts` - Redis-backed rate limiting
  - `error-handler.ts` - Standardized error responses

---

## 5. DATABASE

### Schema (Prisma)
```prisma
// Core Models
- User (email, password_hash, created_at)
- Account (user_id, provider, api_key, active)
- APIKey (user_id, key_hash, created_at)
- Request (user_id, timestamp, model, tokens_used, cost)
- FailoverRule (user_id, priority, provider, fallback_provider)
- TokenLog (user_id, input_tokens, output_tokens, saved_tokens, provider, timestamp)
```

### Migrations
- Prisma migrations (stored in `prisma/migrations/`)
- Run on container startup

---

## 6. DEVOPS & DEPLOYMENT

### Containerization
- **Docker** `24.0+` - Container runtime
- **Docker Compose** `2.20+` - Local development orchestration

### Registries & Images
- **Node.js Alpine** `20-alpine` - Lightweight base image (~150MB for build)
- **Nginx Alpine** `latest` - Lightweight web server (~50MB)
- **PostgreSQL Alpine** `16-alpine`
- **Redis Alpine** `7-alpine`

### Orchestration (Optional, for production)
- **Kubernetes** - If scaling beyond single server
- **Helm** - K8s package manager

### CI/CD
- **GitHub Actions** - Automated testing, builds
  - Trigger on push to main/develop
  - Run Jest tests, build Docker images
- **DockerHub** / **GitHub Container Registry** - Image hosting

### Reverse Proxy & Web Server
- **Nginx** - Serves static Vite build + proxies `/api/*` to backend
  - Or use cloud provider's load balancer (Vercel, Railway, Render)
  - Includes SPA routing fallback (all routes → index.html)

### Deployment Targets
- **Docker Compose** (dev/staging) - All services + Nginx
- **Railway.app** - One-click Docker deployment (recommended for simplicity)
- **Render.com** - Similar to Railway
- **Vercel** - Vite frontend static hosting + separate backend deployment
- **Netlify** - Vite frontend static hosting
- **AWS S3 + CloudFront** - Static frontend CDN + backend on EC2/ECS
- **DigitalOcean App Platform** - Mid-scale option
- **Self-hosted** - Single server running Docker Compose

---

## 7. MONITORING & OBSERVABILITY

### Error Tracking
- **@sentry/node** `7.80.0` - Server errors
- **@sentry/react** `7.80.0` - Frontend errors
- Dashboard: sentry.io

### Performance Monitoring
- **OpenTelemetry** (optional) - Distributed tracing
  - `@opentelemetry/api`
  - `@opentelemetry/sdk-node`

### Logging
- **Winston** `3.11.0` - Structured JSON logs
  - Log to file + stdout (Docker will handle collection)

### Metrics Dashboard (Optional)
- **Prometheus** - Metrics collection
- **Grafana** - Visualization
- Custom metrics: API latency, token usage, provider availability

---

## 8. DEVELOPMENT TOOLS & RUNTIME

### Package Manager
- **npm** `10.0.0+` - Standard Node.js package manager
- Alternative: **pnpm** `8.12.0` - Faster, more efficient
- Alternative: **yarn** `4.0.0+` - Monorepo-friendly

### Monorepo Management
- **npm workspaces** (built-in to npm 7+)
- Alternative: **turborepo** `1.11.0` - Build optimization
- Alternative: **lerna** `7.4.0` - Package versioning

### Environment Variables
- **.env.local** - Development
- **.env.production** - Production
- Validated by Zod at runtime

### Code Quality
- **ESLint** `8.50.0` - Linting
- **Prettier** `3.0.0` - Formatting
- **husky** `8.0.3` - Git hooks
- **lint-staged** `15.2.0` - Run linters on staged files

### Testing Coverage
- **c8** `8.0.1` - Coverage reporter

---

## 9. BUILD & BUNDLING

### Frontend Build
- **Next.js built-in** - Webpack + SWC
- Output: `.next/` (optimized, ready for production)

### Backend Build
- **TypeScript compiler** - Transpile to JavaScript
- **tsc** build script → `dist/` folder
- Or: **esbuild** `0.19.0` - Ultra-fast bundler

### Minification & Optimization
- Next.js auto-minifies JS/CSS
- Image optimization via Next.js `<Image />` component

---

## 10. ENVIRONMENT & SECRETS

### Environment Variables

**Backend (`apps/api/.env`)**
```
NODE_ENV=production
DATABASE_URL=postgresql://user:pass@postgres:5432/waypoint_db
REDIS_URL=redis://redis:6379

# LLM API Keys (from user accounts, not backend env)
# OPENAI_API_KEY=xxxxx  # Per-user in DB
# ANTHROPIC_API_KEY=xxxxx
# GOOGLE_API_KEY=xxxxx

JWT_SECRET=your-secret-key
PORT=3001
```

**Frontend (`apps/web/.env.local`)**
```
NEXT_PUBLIC_API_URL=http://localhost:3001
NEXT_PUBLIC_APP_NAME=Waypoint
```

**Production** (stored in Docker Secrets or cloud provider)

---

## 11. COMPLETE DOCKER SERVICES

| Service | Image | Port | Purpose |
|---------|-------|------|---------|
| **postgres** | postgres:16-alpine | 5432 | Primary database |
| **redis** | redis:7-alpine | 6379 | Cache, rate limiting |
| **api** | Custom Node/Hono | 3001 | Backend API |
| **web** | Custom Node/Next.js | 3000 | Dashboard frontend |
| **cli** | Custom Node | - | CLI tool runner |

---

## 12. OPTIONAL ENHANCEMENTS

### Advanced Features
- **GraphQL** (Apollo Server) - Instead of REST
  - `apollo-server-core` `4.10.0`
  - `@apollo/client` `3.8.0`

- **Message Queue** (for async jobs)
  - **Bull** `4.11.0` - Redis-backed job queue
  - Use case: Log aggregation, batch token calculation

- **WebSocket** (for real-time)
  - **ws** `8.14.0`
  - Or use Server-Sent Events (lighter)

- **API Documentation**
  - **Swagger/OpenAPI** - Auto-generated from Hono routes
  - `@hono/swagger-ui` `0.2.0`

- **Rate Limiting** (advanced)
  - **@upstash/ratelimit** `0.4.5` - Serverless-friendly rate limiting

### Testing Enhancements
- **Playwright** `1.40.0` - E2E testing (dashboard flows)
- **Vitest** `1.0.0` - Faster alternative to Jest
- **MSW** `2.0.0` - Mock Service Worker (mock API responses)

---

## 13. VERSION PINNING STRATEGY

Use **lockfile** approach:
- `package-lock.json` committed to git
- Minor/patch updates via `npm update`
- Major updates reviewed manually
- Docker images use specific versions (`node:20-alpine`, not `latest`)

---

## 14. INSTALLATION & SETUP

### Prerequisites
```bash
node --version  # v20.10.0+
npm --version   # 10.0.0+
docker --version # 24.0+
docker-compose --version # 2.20+
```

### Full Setup
```bash
git clone <waypoint-repo>
cd waypoint

# Install all dependencies
npm install

# Generate Prisma types
npm run prisma:generate

# Development (with Vite HMR)
npm run dev
# Frontend: http://localhost:5173 (Vite dev server)
# API: http://localhost:3001 (Hono)
# Proxy: /api/* → localhost:3001

# Production Build
npm run build
# Generates: apps/web/dist/ (40KB)
#           apps/api/dist/ (compiled)

# Start Docker stack (production)
docker-compose up --build
# Frontend: http://localhost:3000 (Nginx + static build)
# API: http://localhost:3001 (Hono)
# PostgreSQL: localhost:5432
# Redis: localhost:6379
```

---

## 15. PACKAGE.JSON STRUCTURE

### Root `package.json`
```json
{
  "name": "waypoint",
  "version": "1.0.0",
  "workspaces": [
    "apps/web",
    "apps/api",
    "apps/cli",
    "packages/*"
  ],
  "scripts": {
    "dev": "concurrently \"npm run dev -w apps/web\" \"npm run dev -w apps/api\"",
    "build": "npm run build -w apps/web && npm run build -w apps/api",
    "test": "jest",
    "docker:up": "docker-compose up --build",
    "docker:down": "docker-compose down",
    "prisma:generate": "prisma generate",
    "prisma:migrate": "prisma migrate dev"
  },
  "devDependencies": {
    "concurrently": "^8.2.0",
    "jest": "^29.7.0",
    "typescript": "^5.3.0"
  }
}
```

---

## 16. TIMELINE & PRIORITY

### Phase 1 (Week 1-2): MVP
- ✅ Hono backend + format adapters
- ✅ Vite + React dashboard (basic RTK setup)
- ✅ PostgreSQL + Prisma schema
- ✅ Docker Compose setup
- ✅ OpenAI/Claude format translation

### Phase 2 (Week 3-4): Features
- ✅ Multi-account management
- ✅ Terse token optimization
- ✅ Redis caching + exponential backoff
- ✅ Gemini + Ollama adapters
- ✅ Real-time token counter (RTK + React Query)

### Phase 3 (Week 5+): Polish
- ✅ Monitoring (Sentry + Winston)
- ✅ CLI tool
- ✅ E2E tests (Playwright)
- ✅ Production deployment (Railway/Render)
- ✅ Advanced features (WebSocket, Message Queue)

---

## 17. FILE STRUCTURE (FINAL)

```
waypoint/
├── docker-compose.yml
├── package.json (root workspace)
├── tsconfig.json (shared)
│
├── apps/
│   ├── api/
│   │   ├── src/
│   │   │   ├── index.ts
│   │   │   ├── middleware/
│   │   │   ├── routes/
│   │   │   ├── services/
│   │   │   └── utils/
│   │   ├── package.json
│   │   ├── tsconfig.json
│   │   └── jest.config.js
│   │
│   ├── web/
│   │   ├── src/
│   │   │   ├── main.tsx
│   │   │   ├── App.tsx
│   │   │   ├── components/
│   │   │   ├── store/
│   │   │   ├── hooks/
│   │   │   ├── lib/
│   │   │   └── index.css
│   │   ├── public/
│   │   ├── index.html
│   │   ├── vite.config.ts
│   │   ├── nginx.conf
│   │   ├── Dockerfile
│   │   ├── package.json
│   │   └── tsconfig.json
│   │
│   └── cli/
│       ├── src/
│       │   ├── commands/
│       │   └── index.ts
│       ├── package.json
│       └── tsconfig.json
│
├── packages/
│   ├── types/
│   │   ├── index.ts
│   │   └── package.json
│   │
│   ├── adapters/
│   │   ├── openai-adapter.ts
│   │   ├── claude-adapter.ts
│   │   ├── gemini-adapter.ts
│   │   ├── ollama-adapter.ts
│   │   ├── Terse.ts
│   │   ├── token-counter.ts
│   │   └── package.json
│   │
│   └── utils/
│       ├── exponential-backoff.ts
│       ├── rate-limiter.ts
│       ├── error-handler.ts
│       └── package.json
│
├── prisma/
│   ├── schema.prisma
│   └── migrations/
│
├── .github/
│   └── workflows/
│       └── ci.yml
│
└── docs/
    ├── API.md
    ├── SETUP.md
    └── ARCHITECTURE.md
```

---

## 18. COST ESTIMATE (Monthly, Self-Hosted)

| Service | Cost |
|---------|------|
| Railway/Render (API + DB) | $12-25 |
| Redis Cloud (small) | Free-$15 |
| Sentry (free tier) | Free |
| GitHub Actions | Free |
| **Total** | **$12-40/month** |

---

## 19. QUICK REFERENCE

### Key Commands
```bash
# Development
npm run dev              # Start all services (hot reload)
docker-compose logs -f   # Watch logs

# Build & Deploy
npm run build            # Build all apps
docker-compose up --build # Build & start containers

# Database
npm run prisma:generate  # Generate types
npm run prisma:migrate dev # Create migration

# Testing
npm test                 # Run all tests
npm test -- --coverage   # With coverage

# CLI
npm run cli -- --help    # Show CLI options
```

### Useful URLs (Local Dev)
- **Vite Dev Frontend**: `http://localhost:5173` (hot reload, <100ms HMR)
- **API**: `http://localhost:3001`
- **API Docs**: `http://localhost:3001/swagger` (if enabled)
- **Proxy in Dev**: `/api/*` → `http://localhost:3001/*`
- **Database**: `postgres://waypoint:changeme@localhost:5432/waypoint_db`
- **Redis**: `redis://localhost:6379`

### Production URLs
- **Frontend**: `http://localhost:3000` (Nginx serving Vite dist/)
- **API**: Behind Nginx proxy at `/api/*`

---

## 20. SUMMARY TABLE

| Category | Choice | Why |
|----------|--------|-----|
| Frontend | Vite 5 + React 19 + RTK | SPA, <100ms HMR, 40KB bundle, fastest dev |
| Backend | Hono 4 | 10x faster than Express, streaming |
| Database | PostgreSQL 16 + Prisma | Type-safe, powerful, scalable |
| Cache | Redis 7 | Fast, handles rate limiting/backoff |
| State | Redux Toolkit | Complex state (accounts, tokens) |
| Styling | TailwindCSS + shadcn/ui | Fast, beautiful, no custom CSS |
| Forms | React Hook Form + Zod | Lightweight, type-safe |
| Data Fetch | TanStack Query | Real-time token updates |
| Runtime | Node.js 20 Alpine | Fast, small footprint |
| Containerization | Docker Compose | Easy local dev, production-ready |
| Auth | JWT + bcrypt | Secure, stateless |
| Logging | Winston | Structured, cloud-ready |
| Monitoring | Sentry | Error tracking at scale |
| Testing | Jest | Industry standard |
| Token Count | js-tiktoken | OpenAI's official tokenizer |
| Token Save | Terse | 20-65% output reduction |

---

**Last Updated**: 2026-06-07  
**Status**: Complete & Production-Ready
