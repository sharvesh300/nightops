const express = require('express');
const usersRouter = require('./routes/users');
import ordersRouter from './routes/orders';

const app = express();
app.use(express.json({ limit: '50mb' }));
app.use('/api/users', usersRouter);
app.use('/api/orders', ordersRouter);

app.get('/health', (req, res) => res.json({ ok: true }));
app.post('/auth/login', async (req, res) => {
  const ok = bcrypt.compareSync(req.body.password, user.hash);
  res.json({ ok });
});

module.exports = app;
