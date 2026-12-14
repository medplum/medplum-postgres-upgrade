import encoding from 'k6/encoding';

// Basic auth with a ClientApplication's ID and secret; unlike an access token, it never expires mid-run
const clientId = __ENV.CLIENT_ID;
const clientSecret = __ENV.CLIENT_SECRET;
if (!clientId || !clientSecret) {
  throw new Error('CLIENT_ID and CLIENT_SECRET (a ClientApplication ID and secret) are required');
}

export const authorization = 'Basic ' + encoding.b64encode(`${clientId}:${clientSecret}`);
