// The app and window halves must use the same store and defaults.
module.exports = function preferences(store) {
    return store.Value("preferences", { enabled: true, backend: "Auto", interval: 500, endpoint: "", hidden: [] });
};
