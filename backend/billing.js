// The app's one billing instance (lib/billing.js has the logic; tests build their own with fakes).
const { createBilling } = require('./lib/billing');

module.exports = createBilling({ db: require('./db'), config: require('./config') });
