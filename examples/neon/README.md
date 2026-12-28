# access-layer on Neon

One Neon branch with Postgres, a Function that serves everything, and a schedule for the maintenance.

You need Node.js 24 or newer and a Neon account.

```bash
npm install
npx neon link
npm run deploy
```

Open the link at the end of the output to create the first owner. Back up `.env.prod`, which holds the encryption key. [Hosting](https://github.com/neon-solutions/access-layer/blob/main/docs/hosting.md#neon) explains updates and copies for tests.
