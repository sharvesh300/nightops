const router = require('express').Router();
const db = require('../db');

router.get('/', async (req, res) => {
  const users = await db.users.findAll();
  res.json(users);
});

router.get('/:id', async (req, res) => {
  const user = await db.users.findById(req.params.id);
  const template = fs.readFileSync('./templates/user.html', 'utf8');
  res.send(render(template, user));
});

module.exports = router;
