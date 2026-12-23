# MiniBank

A clean, ACID-compliant mini banking web application built with **Node.js**, **Express**, and **Neon PostgreSQL**. It supports account creation/closure, deposits, withdrawals, instant and scheduled transfers, fixed deposits, loans, PDF statements, notifications, and an admin control console.

## Live Demo

[https://atishminibank.onrender.com/](https://atishminibank.onrender.com/)

## Features

* **Authentication & Security:** Bcrypt password hashing (no plaintext passwords stored), server-side token revocation on logout, timing-safe admin login, inactivity auto-logout, security headers, and XSS escaping.
* **Accounts & Core Banking:** Open/close Savings, Current, or Salary accounts, deposit, withdraw, and transfer money between accounts.
* **ACID & Concurrency Protection:**
  * Explicit PostgreSQL transactions (`BEGIN` / `COMMIT` / `ROLLBACK`) with safe retries on transient deadlock/serialization errors (`40P01` / `40001`).
  * Pessimistic row-level locking (`SELECT ... FOR UPDATE`) in ascending `accountNumber` order to prevent overspending and opposing-transfer deadlocks.
  * PostgreSQL-backed `Idempotency-Key` support to prevent duplicate financial operations on double-clicks or retries.
  * Database-level `CHECK` and `UNIQUE` constraints ensuring balances can never go negative and amounts stay valid.
  * `FOR UPDATE SKIP LOCKED` for worker-safe scheduled transfer execution.
* **Additional Banking Features:** Analytics & Charts (Chart.js monthly earnings/expenses and cash flow breakdown), Fixed Deposits (FD), Loans with admin approval/rejection, Scheduled future transfers, Transaction history & search, On-demand PDF statements (jsPDF), Notifications, Dark/Light theme, and Responsive mobile UI.
* **Admin Console:** View system stats, audit logs, transactions, scheduled wires, scoped user details, freeze/unfreeze accounts, suspend/activate users, and review loan applications.

## Screenshots

### Login & Sign Up
<img width="951" height="467" alt="Login and Sign Up" src="https://github.com/user-attachments/assets/89b63f4e-6295-4743-981a-f64da9cfff95" />

### Dark & Light Mode
<img width="959" height="435" alt="Dark Mode" src="https://github.com/user-attachments/assets/efc859c9-e942-4979-8fb2-63e9d6450907" />
<img width="950" height="469" alt="Light Mode" src="https://github.com/user-attachments/assets/c3dca8ec-12b4-438c-a61f-5f37b0fa210e" />

### Dashboard
<img width="950" height="469" alt="Dashboard" src="https://github.com/user-attachments/assets/4fe89171-ec3c-4064-90f3-14c9af7aff0f" />

### Accounts
<img width="959" height="384" alt="Accounts" src="https://github.com/user-attachments/assets/6a2a5eb5-337d-4b16-afb4-65368fc4180e" />

### Transactions
<img width="959" height="373" alt="Transactions" src="https://github.com/user-attachments/assets/eac3a3bb-1eea-424d-a2f6-f199614970f8" />

### Fixed Deposits
<img width="955" height="430" alt="Fixed Deposits" src="https://github.com/user-attachments/assets/8ccfe7cc-57ac-411a-8d2c-194385ea31c6" />

### Loans
<img width="952" height="413" alt="Loans" src="https://github.com/user-attachments/assets/72076f91-6760-4ad5-acbe-ccef5b14b023" />

### Inactivity Auto-Logout
<img width="745" height="353" alt="Inactivity Timeout" src="https://github.com/user-attachments/assets/5a9da11f-f8da-45a3-9077-ce30872e1941" />

## Tech Stack

* **Frontend:** HTML, CSS, JavaScript, Chart.js, jsPDF, Lucide Icons
* **Backend:** Node.js, Express
* **Database:** Neon PostgreSQL (`pg`)
* **Testing:** Node.js built-in test runner (`node:test`)
* **Deployment:** Render

## Project Structure

```text
AtishMiniBank/
├── migrations/
│   ├── 001_acid_constraints_up.sql
│   └── 001_acid_constraints_down.sql
├── public/
│   ├── app.js
│   ├── index.html
│   └── style.css
├── tests/
│   └── banking.test.js
├── db.js
├── server.js
├── package.json
├── package-lock.json
├── render.yaml
├── .env.example
├── .gitignore
└── README.md
```

## Setup & Local Development

### 1. Clone the repository

```bash
git clone https://github.com/Atish0502/AtishMiniBank.git
cd AtishMiniBank
```

### 2. Install dependencies

```bash
npm install
```

### 3. Configure environment variables

Copy `.env.example` to `.env` and fill in your values:

```env
DATABASE_URL=postgresql://<username>:<password>@<host>/<database>?sslmode=require
ADMIN_PASSWORD=your-strong-admin-password
PORT=3000
```

### 4. Start the server

```bash
npm start
```

Tables, indexes, and ACID constraints are initialized automatically and idempotently on startup. Open `http://localhost:3000`.

### 5. Run automated tests

```bash
npm test
```

Runs unit, integration, security, database-constraint, idempotency, and real concurrent (`Promise.all`) tests against PostgreSQL using isolated test users that are cleaned up automatically.

## Deployment on Render

* **Build Command:** `npm install`
* **Start Command:** `npm start`
* **Environment Variables:** `DATABASE_URL`, `ADMIN_PASSWORD`

## Notes

* Never commit `.env` or database credentials.
* To roll back the added constraints/indexes/idempotency table manually (without deleting user data):
  `psql "$DATABASE_URL" -f migrations/001_acid_constraints_down.sql`

## Author

**Atish Paul**

## License

For educational and portfolio/demo purposes.
