# End requests to a model that has gone silent

When a model stops answering, a request waits as long as the gateway allows. Give each lane its own
limit on silence.

`requestTimeoutSeconds` in `models.json` is a whole number from 60 to 3600, default 1200. Anything
else is an error whose message contains "invalid requestTimeoutSeconds".
`shared/models-config.mjs` checks it and passes it on.

In `request-validator/index.js`, `proxyRequest(req, res, body, target)` applies
`target.requestTimeoutSeconds` as given (range checks belong to the config):
- No response headers from the model within the limit: answer 504 with exactly this JSON body, and
  drop the request to the model:
  `{"error":{"message":"Upstream service timed out.","type":"api_error","param":null,"code":"gateway_timeout"}}`
- The headers have gone out but the body stalls for longer than the limit: break off the client's
  connection rather than ending the response cleanly, so the client can tell. What was sent stays
  sent.
- The limit is on silence, not on total time: every chunk from the model restarts the clock.
