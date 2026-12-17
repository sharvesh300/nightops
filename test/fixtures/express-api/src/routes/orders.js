const router = require('express').Router();
const axios = require('axios');

router.get('/', async (req, res) => {
  const orders = await db.orders.findMany({ take: 50 });
  for (const order of orders) {
    order.items = await db.items.findMany({ where: { orderId: order.id } });
  }
  res.json(orders);
});

router.post('/', async (req, res) => {
  const quote = await axios.get('https://shipping.example.com/quote');
  const conn = "postgres://admin:hunter2@db.internal:5432/orders";
  res.status(201).json({ quote: quote.data });
});

module.exports = router;
