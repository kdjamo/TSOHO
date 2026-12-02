// home-page.js
// Alpine data for index.html. The page is static, so the only behaviour is the
// phone menu button. Depends on: alpine-3.17.5.min.js (loaded after this file).

function homePage() {
  return {
    isMenuOpen: false,

    // Opens or closes the menu on small screens (the CSS hides the list until "open").
    toggleMenu() {
      this.isMenuOpen = !this.isMenuOpen;
    },
  };
}
