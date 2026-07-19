import React from 'react'
import ReactDOM from 'react-dom/client'
import { applyTheme, setTheme, loadFonts, setBookmarkScope } from 'lilak-ui'
import App from './App.jsx'
import { applyMainColor } from './theme/main.js'
import './index.css'

applyTheme()          // inject the kit's CSS custom properties
setTheme('bright')    // pin to bright (the main colour is fixed)
loadFonts()           // Pretendard / IBM Plex Sans / D2Coding + set --font-sans
applyMainColor()      // override accent + nav tokens to the service colour
// Namespace kit bookmarks (Files 즐겨찾기) per app — same pattern as elog.
setBookmarkScope((typeof window !== 'undefined' && window.__PORTAL_BASE__) || 'analysis')

ReactDOM.createRoot(document.getElementById('root')).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
)
