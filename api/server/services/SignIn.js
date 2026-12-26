const {
  createScheduleFiles,
  createSignInRenewal,
  createScheduleRenewal,
} = require('@librechat/api');
const methods = require('~/models');

/** What follows a person's sign-in, once it is answered. */
const onSignIn = createSignInRenewal({
  renewals: {
    schedules: () =>
      createScheduleRenewal({
        methods,
        service: require('./Schedules/consent').consent.service,
        getLimits: require('./Schedules').getLimits,
        findOwner: (id) => methods.findScheduleOwner(id),
        ...createScheduleFiles(methods),
      }),
    'event subscriptions': () => require('./Events/subject').renewGrants,
  },
});

module.exports = { onSignIn };
