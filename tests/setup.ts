// Initialize Node's fetch and streams before Vitest starts timing tests.
await new Response("{}").text();

export {};
