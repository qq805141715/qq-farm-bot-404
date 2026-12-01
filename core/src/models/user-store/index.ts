export {};
const auth = require('./auth');
const users = require('./users');

// Create/migrate the first administrator on load. Existing admin.json is
// preserved and its password hash is reused, so the current panel password
// keeps working after the multi-user upgrade.
users.initDefaultAdmin();

module.exports = {
    // Auth / users
    validateUser: users.validateUser,
    registerUser: users.registerUser,
    renewUser: users.renewUser,
    getAllUsers: users.getAllUsers,
    getUserAuthState: users.getUserAuthState,
    updateUser: users.updateUser,
    editUser: users.editUser,
    deleteUser: users.deleteUser,
    changePassword: users.changePassword,
    getUserAccountLimit: users.getUserAccountLimit,
    canAddAccount: users.canAddAccount,
    saveWxLoginConfig: users.saveWxLoginConfig,
    getWxLoginConfig: users.getWxLoginConfig,
    getUserOfflineReminder: users.getUserOfflineReminder,
    setUserOfflineReminder: users.setUserOfflineReminder,
    DEFAULT_ACCOUNT_LIMIT: users.DEFAULT_ACCOUNT_LIMIT,

    // Cards
    getAllCards: users.getAllCards,
    createCard: users.createCard,
    createCardsBatch: users.createCardsBatch,
    updateCard: users.updateCard,
    deleteCard: users.deleteCard,
    deleteCardsBatch: users.deleteCardsBatch,

    // Login logs
    addLoginLog: auth.addLoginLog,
    getLoginLogs: auth.getLoginLogs,
    clearLoginLogs: auth.clearLoginLogs,
};
