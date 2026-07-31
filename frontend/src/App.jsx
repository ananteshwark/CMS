import { Navigate, Route, Routes } from 'react-router-dom'
import Layout from './components/Layout'
import { useAuth } from './auth'
import Login from './pages/Login'
import Dashboard from './pages/Dashboard'
import IngestionLog from './pages/IngestionLog'
import ValidationQueue from './pages/ValidationQueue'
import ValidationScreen from './pages/ValidationScreen'
import DuplicateReview from './pages/DuplicateReview'
import Vendors from './pages/Vendors'
import VendorHistory from './pages/VendorHistory'
import Contracts from './pages/Contracts'
import ManualContract from './pages/ManualContract'
import Import from './pages/Import'
import ContractDetail from './pages/ContractDetail'
import NewContract from './pages/authoring/NewContract'
import AuthoringWorkspace from './pages/authoring/AuthoringWorkspace'
import TemplateLibrary from './pages/authoring/TemplateLibrary'
import ClauseLibrary from './pages/authoring/ClauseLibrary'
import RedlineInbox from './pages/authoring/RedlineInbox'
import RedlineReview from './pages/authoring/RedlineReview'
import SignatureTracking from './pages/authoring/SignatureTracking'
import VendorPortal from './pages/VendorPortal'
import Rules from './pages/Rules'
import Reports from './pages/Reports'
import Audit from './pages/Audit'
import Retention from './pages/Retention'
import SettingsPage from './pages/Settings'

export default function App() {
  const { user } = useAuth()
  if (!user) {
    return (
      <Routes>
        {/* Public, token-scoped vendor collaboration — no login */}
        <Route path="/vendor/:token" element={<VendorPortal />} />
        <Route path="*" element={<Login />} />
      </Routes>
    )
  }
  return (
    <Layout>
      <Routes>
        <Route path="/" element={<Dashboard />} />
        <Route path="/ingestion" element={<IngestionLog />} />
        <Route path="/validation" element={<ValidationQueue />} />
        <Route path="/validation/:srNo" element={<ValidationScreen />} />
        <Route path="/duplicates" element={<DuplicateReview />} />
        <Route path="/vendors" element={<Vendors />} />
        <Route path="/vendors/:vendorId" element={<VendorHistory />} />
        <Route path="/contracts" element={<Contracts />} />
        <Route path="/contracts/import" element={<Import />} />
        <Route path="/contracts/new" element={<ManualContract />} />
        <Route path="/authoring/new" element={<NewContract />} />
        <Route path="/authoring/templates" element={<TemplateLibrary />} />
        <Route path="/authoring/clauses" element={<ClauseLibrary />} />
        <Route path="/authoring/inbox" element={<RedlineInbox />} />
        <Route path="/authoring/signatures" element={<SignatureTracking />} />
        <Route path="/authoring/drafts/:id/redline" element={<RedlineReview />} />
        <Route path="/vendor/:token" element={<VendorPortal />} />
        <Route path="/authoring/drafts/:id" element={<AuthoringWorkspace />} />
        <Route path="/contracts/:srNo" element={<ContractDetail />} />
        <Route path="/rules" element={<Rules />} />
        <Route path="/reports" element={<Reports />} />
        <Route path="/audit" element={<Audit />} />
        <Route path="/retention" element={<Retention />} />
        <Route path="/settings" element={<SettingsPage />} />
        <Route path="*" element={<Navigate to="/" />} />
      </Routes>
    </Layout>
  )
}
