# Tell the waker about open requests

The waker will let a lane finish its open requests before it stops it, so it has to know how many are
open. In `request-validator/index.js`, `proxyRequest` reports every request it sends to a lane:

- `POST <WAKER_URL>/inflight/<container>?delta=1` when the request starts, and the same with
  `delta=-1` when it ends, exactly once, whatever ends it: the response is complete, the client has
  gone, or the lane has failed.
- `<container>` is the target's `host`, URL-encoded.
- Reports about one lane arrive in the order they happened: the end of a quick request must not
  overtake its start.
- A report that fails is logged and otherwise ignored. It never delays or fails the client's request.
- Requests to every lane are reported, the utility lane's too.
