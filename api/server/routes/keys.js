const express = require('express');
const { parseUserKeyRequest } = require('@librechat/api');
const { updateUserKey, deleteUserKey, getUserKeyExpiry } = require('~/models');
const { configMiddleware, requireJwtAuth } = require('~/server/middleware');

const router = express.Router();

router.put('/', requireJwtAuth, configMiddleware, async (req, res) => {
  const request = parseUserKeyRequest(req.body);
  if (!request.ok) {
    return res.status(400).send({ error: request.error.message });
  }
  const { name, value, expiresAt } = request.value;
  await updateUserKey({
    userId: req.user.id,
    name,
    value,
    expiresAt,
    writeFormat: req.config?.credentials?.writeFormat,
  });
  res.status(201).send();
});

router.delete('/:name', requireJwtAuth, async (req, res) => {
  const { name } = req.params;
  await deleteUserKey({ userId: req.user.id, name });
  res.status(204).send();
});

router.delete('/', requireJwtAuth, async (req, res) => {
  const { all } = req.query;

  if (all !== 'true') {
    return res.status(400).send({ error: 'Specify either all=true to delete.' });
  }

  await deleteUserKey({ userId: req.user.id, all: true });

  res.status(204).send();
});

router.get('/', requireJwtAuth, async (req, res) => {
  const { name } = req.query;
  const response = await getUserKeyExpiry({ userId: req.user.id, name });
  res.status(200).send(response);
});

module.exports = router;
