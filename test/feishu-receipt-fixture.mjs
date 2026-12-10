/** Feed the router an already admitted receipt in the durable pre-IM shape. */
export function acceptFeishuReceipt(router, messageId, text, { actor = 'fixture-user', chat = 'fixture-chat', privateChat = true } = {}) {
  const at = router.now()
  return router.acceptFeishuTrigger({
    id: 'feishu-' + messageId,
    kind: 'feishu',
    message: text,
    at,
    source: { kind: 'feishu', chatId: chat, messageId, openId: actor, addressing: 'direct' },
    authorization: { actor, source: 'feishu', addressing: 'direct', messageId, at },
    policy: { addressing: 'direct', chatType: 'p2p', privateChat, msgType: 'text', allowed: true, reason: null },
  })
}
