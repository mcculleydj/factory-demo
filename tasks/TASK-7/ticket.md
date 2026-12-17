# c.header() throws after the response body has been read

In a middleware, after `await next()`, the code reads the body of the response, then calls `c.header()`, then replaces the response.

```ts
import { Hono } from 'hono'
import { createMiddleware } from 'hono/factory'

const app = new Hono()
const middleware = createMiddleware(async (c, next) => {
  await next()
  await c.res.text()
  c.header('x-something', 'hey') // throws
  c.res = c.text('alternative response')
})

export default app.use(middleware).get('*', (c) => c.text('ok'))
```

## Error

`c.header()` throws:

```
TypeError: Response body object should not be disturbed or locked
```

Other Context methods that set a header, such as `c.redirect()`, fail the same way.

## Expected behavior

Calling `c.header()` after the response body has been read does not throw, and the header is applied to the response. This also holds after `c.res` has been assigned a new `Response` and that response's body has been read. For the example above, every request responds with `alternative response` and the header `x-something: hey`.
