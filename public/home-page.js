// home-page.js
// Alpine data for index.html: the standard loading / errorMessage / data trio.
// Depends on: config.js (SITE_CONFIG). Will use api.js once a backend is chosen.

function homePage() {
  return {
    loading: true,
    errorMessage: "",
    data: null,
    siteName: SITE_CONFIG.siteName,

    async loadPage() {
      // Nothing to load yet. When a backend exists, call callApi() here
      // and set this.data or this.errorMessage from the result.
      this.loading = false;
    },
  };
}
