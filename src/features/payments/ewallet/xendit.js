const { xenditPaymentRequestClient } = require('../../../config/xendit');

const CALL_TIMEOUT_MS = 10000;

const EWALLET_CHANNELS = { gcash: 'GCASH', maya: 'PAYMAYA' };

const withTimeout = (promise, ms) => {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('xendit call timed out')), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
};

const createEwalletRequest = async ({ paymentId, amount, method }) => {
  const request = await withTimeout(
    xenditPaymentRequestClient.createPaymentRequest({
      data: {
        country: 'PH',
        currency: 'PHP',
        amount,
        referenceId: paymentId,
        paymentMethod: {
          type: 'EWALLET',
          reusability: 'ONE_TIME_USE',
          ewallet: {
            channelCode: EWALLET_CHANNELS[method],
            channelProperties: {
              successReturnUrl: `${process.env.APP_URL}/booking/success?external_id=${paymentId}`,
              failureReturnUrl: `${process.env.APP_URL}/booking/failed`,
              cancelReturnUrl: `${process.env.APP_URL}/booking/failed`,
            },
          },
        },
      },
    }),
    CALL_TIMEOUT_MS,
  );

  const redirect = request.actions?.find((action) => action.urlType === 'WEB');
  if (!redirect) throw new Error('no redirect action returned from xendit');

  return { requestId: request.id, checkoutUrl: redirect.url };
};

const lookupEwalletRequests = async (paymentId) => {
  const response = await withTimeout(
    xenditPaymentRequestClient.getAllPaymentRequests({
      referenceId: [paymentId],
    }),
    CALL_TIMEOUT_MS,
  );
  return response?.data || [];
};

module.exports = {
  EWALLET_CHANNELS,
  createEwalletRequest,
  lookupEwalletRequests,
};
