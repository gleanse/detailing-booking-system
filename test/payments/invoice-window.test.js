// INVOICE WINDOW
// the hold must outlast the xendit invoice, otherwise a customer could pay for a slot that was freed
// reads the controller and query source, no database needed
const fs = require('fs');
const path = require('path');

const readPaymentsSource = (relativePath) =>
  fs.readFileSync(
    path.join(__dirname, '../../src/features/payments', relativePath),
    'utf8',
  );

const controllerSource = readPaymentsSource('invoice/controller.js');
const querySource = readPaymentsSource('queries.js');

const invoiceSeconds = Number(
  /invoiceDuration:\s*(\d+)/.exec(controllerSource)?.[1],
);
const holdMinutes = Number(
  /SET expires_at = NOW\(\) \+ INTERVAL '(\d+) minutes'/.exec(querySource)?.[1],
);
const invoiceMinutes = invoiceSeconds / 60;

describe('invoice window', () => {
  it('reads both durations from the source', () => {
    expect(Number.isFinite(invoiceMinutes)).toBe(true);
    expect(Number.isFinite(holdMinutes)).toBe(true);
  });

  it('keeps the hold longer than the invoice', () => {
    expect(holdMinutes).toBeGreaterThan(invoiceMinutes);
  });
});
