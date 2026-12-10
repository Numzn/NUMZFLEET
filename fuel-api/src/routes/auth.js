import express from 'express';
import { loginWithTraccarBridge } from '../auth/loginController.js';
import { createGoogleCallback } from '../auth/googleCallbackController.js';

const router = express.Router();

router.post('/login', loginWithTraccarBridge);
router.get('/google/callback', createGoogleCallback());

export default router;
