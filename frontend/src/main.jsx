import React from 'react'
import ReactDOM from 'react-dom/client'
import { BrowserRouter } from 'react-router-dom'
import App from './App'
import { AuthProvider } from './auth'
import { I18nProvider } from './i18n'
import { initTheme } from './theme'
import ConfirmHost from './components/ConfirmHost'
import './styles.css'

initTheme()

ReactDOM.createRoot(document.getElementById('root')).render(
  <React.StrictMode>
    <BrowserRouter>
      {/* Outside AuthProvider: the sign-in page has to be readable before
          anybody has an account to carry a preference on. */}
      <I18nProvider>
        <AuthProvider>
          <App />
          <ConfirmHost />
        </AuthProvider>
      </I18nProvider>
    </BrowserRouter>
  </React.StrictMode>
)
