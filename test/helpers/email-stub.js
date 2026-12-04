const sentFor = [];

const emailModule = {
  sendBookingConfirmationEmail: async (details) => {
    sentFor.push(details.id);
  },
};

const emailsSentFor = (bookingId) =>
  sentFor.filter((id) => id === bookingId).length;

module.exports = { emailModule, emailsSentFor };
