const str = { type: 'string' };
const num = { type: 'number' };
const int = { type: 'integer' };
const obj = (properties, required = Object.keys(properties)) => ({ type: 'object', properties, required });
const point = obj({ lat: num, lng: num });

function op(summary, { body, params = [], secured = true, roles } = {}) {
  return {
    summary: roles ? `${summary} (${roles})` : summary,
    security: secured ? [{ bearer: [] }] : [],
    parameters: params,
    ...(body && { requestBody: { required: true, content: { 'application/json': { schema: body } } } }),
    responses: {
      200: { description: 'OK' },
      default: { description: 'Error', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
    },
  };
}
const path = (name) => ({ name, in: 'path', required: true, schema: str });
const header = (name) => ({ name, in: 'header', required: true, schema: str });

export const openapi = {
  openapi: '3.0.3',
  info: { title: 'Tomato Live', version: '1.0.0' },
  components: {
    securitySchemes: { bearer: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' } },
    schemas: { Error: obj({ error: obj({ code: str, message: str, details: { type: 'array', items: {} } }, ['code', 'message']) }) },
  },
  paths: {
    '/api/auth/register': { post: op('Register', { secured: false, body: obj({ role: { type: 'string', enum: ['customer', 'restaurant', 'rider'] }, name: str, email: str, password: str, lat: num, lng: num, capacity: int }, ['role', 'name', 'email', 'password']) }) },
    '/api/auth/login': { post: op('Login', { secured: false, body: obj({ email: str, password: str }) }) },
    '/api/orders': { post: op('Create order; returns 201', { roles: 'customer', params: [header('Idempotency-Key')], body: obj({ restaurant_id: str, items: { type: 'array', items: obj({ name: str, qty: int, price: int }) }, drop: point }, ['restaurant_id']) }) },
    '/api/orders/{id}': { get: op('Get order with rider location and ETA', { params: [path('id')] }) },
    '/api/orders/{id}/status': { post: op('Change status', { params: [path('id')], body: obj({ status: { type: 'string', enum: ['ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'] } }) }) },
    '/api/orders/{id}/track': { get: op('SSE stream: snapshot, status, location events', { params: [path('id'), { name: 'token', in: 'query', schema: str }] }) },
    '/api/riders/{id}/location': { post: op('Location ping', { roles: 'rider', params: [path('id')], body: point }) },
    '/api/riders/{id}/offers': { get: op('Open offers', { roles: 'rider', params: [path('id')] }) },
    '/api/riders/{id}/offers/{offerId}/accept': { post: op('Accept offer', { roles: 'rider', params: [path('id'), path('offerId')] }) },
    '/api/payments/webhook': { post: op('Signed payment webhook', { secured: false, params: [header('X-Signature')], body: obj({ id: str, type: str, data: obj({ order_id: str, amount: int }) }) }) },
    '/api/support/ask': { post: op('Ask about an order', { roles: 'customer', body: obj({ question: str, order_id: str }, ['question']) }) },
    '/api/ops/delays': { get: op('Delay reasons, last 24h', { roles: 'admin' }) },
    '/api/eval/actors': { post: op('Test actors (only when ENABLE_EVAL_HOOKS=true)', { secured: false, body: obj({ riders: int, restaurants: int, customers: int, near: point, rider_capacity: int }) }) },
  },
};
