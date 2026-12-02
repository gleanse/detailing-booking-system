const originalLog = console.log;

// the pool logs this on every new connection, which floods the output of tests that open many
jest.spyOn(console, 'log').mockImplementation((...args) => {
  if (args[0] === 'Connected to PostgreSQL database') return;
  originalLog(...args);
});
