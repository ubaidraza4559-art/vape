# EMBERLY VAPE — Vercel Version (Node + Neon Postgres)

**Ye Vercel variant hai, original Mongo version nahi.** Original full-stack
source `~/workspace/emberly/` mein maujood hai (React + Vite frontend,
Node + Express + MongoDB backend) aur **bilkul intact hai — is folder ne
us mein kuch change nahi kiya**. MongoDB Vercel par nahi chalta, is liye
ye version Node + Express + Postgres (Neon) hai, taake Vercel par deploy
ho sake. Frontend, design, prices aur API shape original jaisi hi hai.

## Kya hai is mein
- **2,125 vape products** — VapeMall.pk catalogue (data/products.json),
  har product ki real photo VapeMall ke Shopify CDN se, prices PKR mein
  **30% off** (jaise Voopoo Argus G4: VapeMall Rs 7,600 → yahan Rs 5,300;
  median Rs 2,800 → Rs 1,950). Har card par original price kata hua
  aur `-30%` badge dikhta hai.
- **18+ age gate**, animated hero, search, category chips, brand/price
  sort, 48 products at a time with Load More.
- **Full-stack:** signup/login (JWT Bearer, pehla account **admin**
  banta hai), cart, demo checkout / Cash on Delivery, order history,
  admin product add/delete (API).
- **Database:** Postgres (Neon on Vercel, local Postgres for dev).
  `ensureDb()` tables banata hai aur products **sirf tab seed karta hai
  jab products table khali ho**. Agar `DATABASE_URL` missing ho ya
  Postgres down ho, API **503** deti hai — kisi aur store par silently
  fall back nahi karti.

## Honest limits
1. **Checkout demo / COD only hai** — koi payment gateway connected
   nahi hai, online payment nahi liya jata. Real paise mat lein jab tak
   Stripe/PayPal connect na ho.
2. **18+ only** — vape adults ke liye hai; age gate frontend mein hai.
3. **Photos hotlinked hain** — VapeMall.pk ke CDN URLs use hote hain,
   copy nahi ki gayi hain. Agar VapeMall koi photo hata de, woh card
   par nahi dikhegi.
4. **Email verification / password reset** v1 mein nahi hai.

## Local run
```bash
npm install
DATABASE_URL=postgresql://<user>:<password>@localhost:5432/emberly_vercel \
JWT_SECRET=<a-long-random-string> \
node server.js
# http://localhost:3000 — pehla signup Admin banega
# Admin banana (CLI): node server.js --create-user admin@example.com <password> "Admin"
```

Frontend dobara build karna ho to (dist pehle se `public/` mein hai):
```bash
cp -r ~/workspace/emberly/frontend /tmp/emberly-frontend-build
cd /tmp/emberly-frontend-build
npm install
VITE_API_URL=/api npm run build
cp -r dist/* ~/workspace/emberly-vercel/public/
```
`VITE_API_URL=/api` zaroori hai taake built frontend same-origin `/api`
use kare (Vercel par frontend aur API ek hi domain par hote hain).
Original `~/workspace/emberly/frontend/` mein kuch change mat karein.

## Vercel + Neon deploy (dashboard se hoga — is task mein deploy NAHI kiya gaya)
1. GitHub par naya repo banayein (Muse GitHub App repo create nahi kar
   sakta — BizPilot/GEGABYTE mein bhi aap ne manually banaya tha), is
   folder ka code push karein, koi secret repo mein mat dalein.
   **BizPilot ka Neon database (neon-charcoal-engine) aur GEGABYTE ka
   database (gegabyte-db) dobara use mat karein** — un mein un projects
   ka data hai. Emberly Vape ke liye alag Neon database banayein.
2. Vercel → New Project → woh repo connect karein → Deploy.
3. Vercel dashboard → Storage → Create Database → Neon → **Free plan
   only, koi payment nahi** → us database ko is project se connect
   karein. Is se `DATABASE_URL` / `POSTGRES_URL` env vars automatically
   project mein aa jayengi.
4. Vercel → Project → Settings → Environment Variables mein
   `JWT_SECRET` (koi lambi random string) add karein.
5. Redeploy karein, phir live verify karein: age gate → 2,125 products
   → search "Argus G4" → bag → signup → COD order → order history →
   reload ke baad bhi order maujood.

## Env vars (Vercel ko ye chahiye)
- `DATABASE_URL` — Neon Postgres connection string (Vercel Neon
  integration se auto-set hota hai)
- `JWT_SECRET` — lambi random string (auth ke liye zaroori)
- `PORT` — local only

## API (original frontend ke expectations ke mutabiq)
- `GET /api/health` → `{ok:true, db:"postgres", products:2125}` (DB down ho to 503)
- `GET /api/products?q=&category=` → products array (`_id`, `originalPrice`, `createdAt` Mongo-shape mein)
- `GET /api/products/:id`
- `POST /api/products` (admin only), `DELETE /api/products/:id` (admin only)
- `POST /api/auth/register`, `POST /api/auth/login` → `{token, user}` (Bearer JWT, 7 din)
- `POST /api/orders` (login zaroori), `GET /api/orders/mine`, `GET /api/orders` (admin)
