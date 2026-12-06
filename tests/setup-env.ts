// Offline test fixtures must never be exported to the production analytics account.
// An explicit empty value also prevents dotenv from importing the local key.
process.env.POSTHOG_API_KEY = '';
