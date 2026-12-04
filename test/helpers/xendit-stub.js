// remembers every invoice and e-wallet request it creates, a test changes their status to play what xendit says
// a payment id with no answer set, or the answer 'throw', behaves like an unreachable xendit
const xendit = {
  invoiceCalls: 0,
  requestCalls: 0,
  created: [],
  invoices: {},
  requests: {},
  expireCalls: [],
  failNextInvoice: false,
  failNextCreate: false,
  createDelayMs: 0,
};

const findInvoice = (id) =>
  Object.values(xendit.invoices)
    .filter(Array.isArray)
    .flat()
    .find((invoice) => invoice.id === id);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const xenditModule = {
  xenditClient: {},
  xenditInvoiceClient: {
    createInvoice: async ({ data }) => {
      if (xendit.createDelayMs) await sleep(xendit.createDelayMs);
      if (xendit.failNextInvoice) {
        xendit.failNextInvoice = false;
        throw new Error('boom internal xendit failure');
      }
      const number = ++xendit.invoiceCalls;
      const id = `inv_test_${number}`;
      xendit.invoices[data.externalId] = [{ id, status: 'PENDING' }];
      return { id, invoiceUrl: `https://checkout.test/${number}` };
    },
    getInvoices: async ({ externalId }) => {
      const list = xendit.invoices[externalId];
      if (list === undefined || list === 'throw') {
        throw new Error('xendit is not answering');
      }
      return list.map((invoice) => ({ ...invoice }));
    },
    expireInvoice: async ({ invoiceId }) => {
      xendit.expireCalls.push(invoiceId);
      const invoice = findInvoice(invoiceId);
      invoice.status = 'EXPIRED';
      return { ...invoice };
    },
  },
  xenditPaymentRequestClient: {
    createPaymentRequest: async ({ data }) => {
      if (xendit.createDelayMs) await sleep(xendit.createDelayMs);
      if (xendit.failNextCreate) {
        xendit.failNextCreate = false;
        throw new Error('boom internal xendit failure');
      }
      const number = ++xendit.requestCalls;
      xendit.created.push(data);
      const id = `pr_test_${number}`;
      xendit.requests[data.referenceId] = [{ id, status: 'REQUIRES_ACTION' }];
      return {
        id,
        actions: [{ urlType: 'WEB', url: `https://ewallet.test/${number}` }],
      };
    },
    getAllPaymentRequests: async ({ referenceId }) => {
      const list = xendit.requests[referenceId[0]];
      if (list === undefined || list === 'throw') {
        throw new Error('xendit is not answering');
      }
      return { data: list.map((request) => ({ ...request })) };
    },
  },
};

module.exports = { xendit, xenditModule };
