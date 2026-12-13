# Money tracker

Link to open the dashboard [here](https://money-tracker.giacomo-bastianel.workers.dev/)

Your own expenses app:

- **Every Apple Pay payment**, from any card in your Wallet (Revolut, KBC, credit card…) → a Telegram message within seconds: *"💸 €12.50 at Delhaize — what was this?"* with a button per category and **⏰ Remind me tomorrow** (asks again the next evening at 19:00).
- **Recurring payments** you set up once (rent, phone plan, Netflix, insurance, salary) are added on their date automatically, already categorised, so your totals don't depend on Apple Pay alone.
- **Every 6 hours** it also reads your Revolut statement through open banking. That catches what Apple Pay can't see, like online payments, direct debits, transfers and your salary. It matches payments it already knows, so you're never asked twice.
- **A password-protected dashboard** (works great on your phone, see "Add to Home Screen" below): monthly income / spent / saved / left over, a 12-month chart, spending by category with budgets, a full transaction list you can edit, and CSV export.

Everything runs on free tiers: Cloudflare Workers + D1 (database), Telegram, Enable Banking (free for linking your own accounts), GitHub Actions.

Setup takes about 30–45 minutes, once.

---

## 1 · Make the Telegram bot (2 min)

1. In Telegram, open **@BotFather** → send `/newbot` → pick a name (e.g. *Money*) and a username ending in `bot`.
2. Copy the **token** it gives you (looks like `123456789:AA...`). You'll paste it into GitHub in step 3.

## 2 · Cloudflare (10 min)

1. Sign up at **dash.cloudflare.com** (free).
2. Open **Workers & Pages** once. If asked, choose your free `*.workers.dev` subdomain.
3. **Create the database:** *Storage & Databases → D1 → Create* → name it `money-tracker` → copy its **Database ID**.
4. **Account ID:** shown on the right side of the *Workers & Pages* overview (or in the URL after `dash.cloudflare.com/`).
5. **API token:** top-right profile → *My Profile → API Tokens → Create Token* → use the template **Edit Cloudflare Workers** → under *Permissions* click *+ Add more* → **Account · D1 · Edit** → create, and copy the token.

## 3 · GitHub (10 min)

1. Create a **private** repository (e.g. `money-tracker`).
2. Upload this folder to it. The easiest way is from a terminal inside this folder:
   ```bash
   git init && git add . && git commit -m "Money tracker"
   git branch -M main
   git remote add origin https://github.com/<you>/money-tracker.git
   git push -u origin main
   ```
   (If you drag-and-drop in the GitHub website instead, make sure the hidden `.github` folder comes along. On a Mac, press ⌘⇧. in Finder to show hidden files.)
3. In the repo: **Settings → Secrets and variables → Actions → New repository secret**, and add:

   | Name | Value |
   |---|---|
   | `CLOUDFLARE_API_TOKEN` | the API token from step 2.5 |
   | `CLOUDFLARE_ACCOUNT_ID` | your account ID |
   | `D1_DATABASE_ID` | the database ID |
   | `DASHBOARD_PASSWORD` | a long password for your dashboard |
   | `TELEGRAM_BOT_TOKEN` | the bot token from step 1 |

4. Go to **Actions → Deploy to Cloudflare → Run workflow**. When it's green, the log of the *Deploy worker* step shows your address, like `https://money-tracker.<your-subdomain>.workers.dev`.

From now on every push to `main` redeploys automatically.

## 4 · Connect Telegram (1 min)

Open your address → sign in → **Settings → Connect Telegram** → tap **Open @yourbot and press Start**. The bot replies "Linked!". Try `/add 4.50 coffee` to see the category buttons.

Only your Telegram account can use the bot. Messages from anyone else are ignored.

## 5 · iPhone: ask me after every Apple Pay payment (5 min)

In the dashboard, **Settings → 2 · iPhone** has your URL and key with copy buttons. Then on your iPhone:

1. **Shortcuts** app → **Automation** → **＋** → **Transaction** (called **Wallet** on newer iOS).
2. Select **all your cards** (every card you pay with). Select **Run Immediately** (turn off "Notify When Run" if you like) → **Next** → **New Blank Automation**.
3. Add the action **Get Contents of URL**, paste your URL (`https://…/api/ingest`).
4. Tap **›** to expand it:
   - **Method:** POST
   - **Headers:** add `Authorization` → paste the header value (`Bearer …`)
   - **Request Body:** JSON, with three Text fields:
     - `amount` → tap the value → *Shortcut Input* → tap it again → **Amount**
     - `merchant` → *Shortcut Input* → **Merchant**
     - `card` → *Shortcut Input* → **Card**
5. Done. Pay for something small, and a Telegram message should arrive within seconds. You can also press **Send a test payment** in Settings.
6. After your first payments, Settings lists the cards it has seen. **Tick the ones that are Revolut cards.** Their payments also show up on your Revolut statement, so they get matched instead of asked about twice. Payments from other cards are only known through Apple Pay, so they're never matched to Revolut. (Cards with "Revolut" in their Wallet name are ticked automatically.)

**Optional (iOS 27+):** Shortcuts also has a **Notification** automation trigger. Point one at the **Revolut** app's notifications with the same URL and header, and send JSON fields `title` and `body` (the notification's title and body). This catches online card payments too. The app reads the amount and merchant out of the text and ignores duplicates within 10 minutes, so it's fine to have both automations.

## 6 · Revolut open banking (10 min, catches everything else)

This gives **read-only** access to your Revolut transactions through Enable Banking, a licensed open-banking provider. It can never move money.

1. Sign up at **enablebanking.com** → open the **Control Panel**.
2. **Applications → Add a new application**:
   - Environment: **Production**
   - Allowed redirect URL: `https://<your-address>/bank/callback`
   - Let it **generate the private key in your browser**. A `.pem` file downloads, and its file name is your **application ID**. Keep the file safe.
3. Activate the application by **linking your own accounts** as the Control Panel asks (link your Revolut account there). This puts it in *restricted mode*: free, and limited to your own accounts.
4. Add two more GitHub secrets:
   - `EB_APP_ID`: the application ID (the `.pem` file's name without `.pem`)
   - `EB_PRIVATE_KEY`: open the `.pem` in a text editor and paste the **whole** content, including the `-----BEGIN` / `-----END` lines
5. Run the workflow again (**Actions → Deploy to Cloudflare → Run workflow**).
6. Dashboard → **Settings → Connect Revolut** → approve in the Revolut app.

On the first connection it imports **this month so far** and sends one summary message instead of 40 questions. Send `/pending` to go through them, or use the dashboard. After that, each new payment gets its own question (or a summary if more than 8 arrive at once).

**Good to know:**
- Banks allow about **4 automatic checks a day**, so open-banking payments show up within ~6 hours. Apple Pay payments are instant.
- The connection lasts up to 180 days. A week before it runs out, the bot reminds you to tap **Reconnect Revolut**.
- If your Revolut account isn't Belgian, change `BANK_COUNTRY` in `wrangler.toml` (e.g. `LT`, `IE`, `FR`).

## 7 · Add your recurring payments

Dashboard → **Recurring** → fill in name, amount, category, how often (weekly / monthly / every 3 months / yearly), and the date of the first payment.

- If the first date is in the past, the payments since then are added straight away, and every next one is added on its date.
- **Paid from:**
  - *Another account* (e.g. rent from your main bank): it's simply added on its date.
  - *Revolut*: it's added on its date too, and when the Revolut statement shows the real payment, the two get linked instead of counted twice. Add the **text that appears on the statement** (e.g. `Proximus`, `Netflix`). Then it's matched even when the amount changes from month to month (the real amount replaces the planned one), or when it's charged a few days early.
- **Pause** stops future payments. **Delete** removes the schedule but keeps the payments already logged.
- The Overview shows what your recurring payments cost per month, and what's coming up in the next 31 days.

## 8 · Make it feel like an app

On your iPhone, open the dashboard in **Safari → Share → Add to Home Screen**. It opens full-screen like an app, and you stay signed in for 30 days.

---

## Using it

**Telegram**
- Tap a category → saved. Tap **✏️ Change** on an answered message to fix it.
- **⏰ Remind me tomorrow** → asks again the next day at 19:00 (change `REMIND_HOUR` in `wrangler.toml`).
- Each evening at 19:00, if anything has waited more than a day, you get one gentle nudge.
- **Reply** to a question with text to add a note.
- `/pending`: go through everything without a category
- `/add 12.50 lunch`: log cash; `/add +2500 salary`: log money coming in
- `/month`: this month so far

**How the totals work**
- Each category has a type: **Income**, **Spending**, **Savings** or **Ignore** (for transfers between your own accounts, top-ups and so on).
- **Left over = income − spent − saved.**
- Money *coming in* on a spending category counts as a refund and lowers that category's total.
- Moving money into a Revolut savings vault? Categorise it as **Savings**.

**Dashboard**
- *Overview*: the month's totals, 12-month chart (tap **Show the numbers** for a table), spending by category with budget markers.
- *Payments*: every payment with where it came from (Apple Pay + card, Revolut statement, recurring, manual). Change categories, add cash payments, delete, or re-send one to Telegram.
- *Recurring*: your rent, subscriptions and salary schedules.
- *Budgets*: monthly limits per category (savings categories use it as a goal), add your own categories.
- *Settings*: connections, the iPhone key, **Download CSV** (opens in Excel / Numbers / Google Sheets).

## Security notes

- The dashboard needs your password. Sessions last 30 days, and changing `DASHBOARD_PASSWORD` signs out every device. After 10 wrong passwords, logins pause for 15 minutes.
- The iPhone key can only *add* payments, never read them. You can rotate it in Settings.
- The Telegram webhook checks a secret Telegram sends with every update, and the bot only answers your chat.
- Bank access is read-only, and your bank login never touches this app (you approve inside Revolut).
- Keep the GitHub repo **private** and never commit the `.pem` file (it's in `.gitignore`).

## Tinkering locally (optional)

```bash
npm install
npx wrangler d1 migrations apply DB --local
printf 'DASHBOARD_PASSWORD="test"\n' > .dev.vars
npm run dev          # http://localhost:8787
```

Files: `src/index.js` (routes, login, dashboard API), `src/telegram.js` (the bot), `src/bank.js` (Enable Banking), `src/recurring.js` (recurring payments), `src/db.js` (queries), `src/ui/app.html` (the dashboard), `migrations/` (database tables and starting categories).
