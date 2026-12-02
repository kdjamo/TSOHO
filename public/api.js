// api.js
// The ONE place pages call the backend. Pages never build URLs or headers.
// Depends on: config.js (SITE_CONFIG.apiBaseUrl). Not used by a page until a backend is chosen.

// Every call returns the same shape: { isOk, data, errorMessage }.
// errorMessage is plain English for the user; details go to the browser console.
async function callApi(path, options = {}) {
  if (!SITE_CONFIG.apiBaseUrl) {
    return { isOk: false, data: null, errorMessage: "No backend is set up yet." };
  }

  const url = SITE_CONFIG.apiBaseUrl + path;
  const requestOptions = {
    method: options.method || "GET",
    headers: { "Content-Type": "application/json" },
  };

  // Login token (when logins exist) is added here so pages never handle it.
  const loginToken = getLoginToken();
  if (loginToken) {
    requestOptions.headers["Authorization"] = "Bearer " + loginToken;
  }

  if (options.body) {
    requestOptions.body = JSON.stringify(options.body);
  }

  try {
    const response = await fetch(url, requestOptions);
    const data = await response.json();

    if (!response.ok) {
      console.error("API call failed", new Date().toISOString(), requestOptions.method, path, response.status, data);
      return { isOk: false, data: null, errorMessage: "Something went wrong. Please try again." };
    }

    return { isOk: true, data: data, errorMessage: "" };
  } catch (error) {
    console.error("API call crashed", new Date().toISOString(), requestOptions.method, path, error);
    return { isOk: false, data: null, errorMessage: "We could not reach the server. Please try again." };
  }
}

// Returns the saved login token, or an empty string if the user is not logged in.
function getLoginToken() {
  try {
    return localStorage.getItem("tsoho_login_token") || "";
  } catch (error) {
    return "";
  }
}
