// For a private deployment add the exact trusted, authenticated UI origin here.
export const guardOriginAllowed = Object.freeze([
    'http://127.0.0.1:8000',
    'http://localhost:8000',
]).includes(location.origin);
