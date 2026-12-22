import { Router } from 'express';
import {
  getFileManagerDashboard,
  createFolder,
  uploadFiles,
  getAllFiles,
  getFileDetails,
  updateFile,
  deleteFile,
  downloadManagedFile,
  getAllocationEligibleUsers,
  allocateFile,
  getAllocations,
  updateAllocation,
  reassignAllocation,
  revokeAllocation,
  getAdminSentHistory,
  getFileActivityLogs,
  getAuthorizedFiles,
  getAuthorizedRecipients,
  getSubAllocationEligibleUsers,
  allocateDownstream,
  getFileAttachment,
  getEmailConnections,
  connectGmailStart,
  connectOutlookStart,
  gmailOAuthCallback,
  outlookOAuthCallback,
  disconnectEmailAccount,
  refreshEmailAccessToken,
  sendEmailWithFiles,
  getUserSentHistory,
} from '../controllers/fileManagerController';
import { authenticateToken, requireRole } from '../middleware/auth';

export const fileManagerRouter = Router();
fileManagerRouter.use(authenticateToken, requireRole(['SUPER_ADMIN', 'ADMIN']));

fileManagerRouter.get('/dashboard', getFileManagerDashboard);
fileManagerRouter.post('/folders', createFolder);
fileManagerRouter.post('/files/upload', uploadFiles);
fileManagerRouter.get('/files', getAllFiles);
fileManagerRouter.get('/files/:id', getFileDetails);
fileManagerRouter.put('/files/:id', updateFile);
fileManagerRouter.delete('/files/:id', deleteFile);
fileManagerRouter.get('/files/:id/download', downloadManagedFile);

fileManagerRouter.get('/eligible-users', getAllocationEligibleUsers);
fileManagerRouter.post('/allocations', allocateFile);
fileManagerRouter.get('/allocations', getAllocations);
fileManagerRouter.put('/allocations/:id', updateAllocation);
fileManagerRouter.post('/allocations/:id/reassign', reassignAllocation);
fileManagerRouter.post('/allocations/:id/revoke', revokeAllocation);

fileManagerRouter.get('/sent-history', getAdminSentHistory);
fileManagerRouter.get('/activity-logs', getFileActivityLogs);

export const fileSenderRouter = Router();
// Public OAuth callbacks (validated via signed JWT `state`)
fileSenderRouter.get('/email/callback/gmail', gmailOAuthCallback);
fileSenderRouter.get('/email/callback/outlook', outlookOAuthCallback);

// Authenticated File Sender endpoints (HR, Manager, Supervisor only — Employee blocked by default)
fileSenderRouter.use(authenticateToken, requireRole(['HR', 'MANAGER', 'SUPERVISOR']));

fileSenderRouter.get('/files', getAuthorizedFiles);
fileSenderRouter.get('/files/:id/download', downloadManagedFile);
fileSenderRouter.get('/recipients', getAuthorizedRecipients);
fileSenderRouter.get('/sub-eligible-users', getSubAllocationEligibleUsers);
fileSenderRouter.post('/allocate', allocateDownstream);
fileSenderRouter.get('/attachments/:fileId', getFileAttachment);
fileSenderRouter.post('/send-email', sendEmailWithFiles);
fileSenderRouter.get('/sent-history', getUserSentHistory);

fileSenderRouter.get('/email/connections', getEmailConnections);
fileSenderRouter.get('/email/connect/gmail', connectGmailStart);
fileSenderRouter.get('/email/connect/outlook', connectOutlookStart);
fileSenderRouter.delete('/email/disconnect/:provider', disconnectEmailAccount);
fileSenderRouter.post('/email/refresh', refreshEmailAccessToken);
