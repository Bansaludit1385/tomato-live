// Creates the demo accounts listed in the README. Safe to run again.
const BASE = process.env.BASE_URL || 'http://localhost:3000';
for (const role of ['customer', 'restaurant', 'rider']) {
  const res = await fetch(`${BASE}/api/auth/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      role, name: `Demo ${role}`, email: `demo.${role}@tomato.local`, password: 'demo-pass-123',
      ...(role === 'restaurant' && { lat: 30.9, lng: 75.85 }),
    }),
  });
  console.log(role, res.status === 201 ? 'created' : res.status === 409 ? 'already exists' : `failed ${res.status}`);
}
