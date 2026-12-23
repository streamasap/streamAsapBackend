import express from 'express';
import jwt from 'jsonwebtoken';
import logger from '../../config/logger.js';
import { User } from '../../config/models.js';
import redis from '../../config/redis.js';

const router = express.Router();

// Send OTP
router.post('/send-otp', async (req, res) => {
  const { phone } = req.body;
  if (!phone) return res.status(400).json({ error: "Phone number is required." });

  try {
    const code = Math.floor(100000 + Math.random() * 900000).toString();
    const redisKey = `otp:${phone}`;

    await redis.set(redisKey, code, 'EX', 300);

    logger.info(`OTP generated for ${phone}: ${code}`);
    
    // send code to user phone using twilio

    return res.status(200).json({
      success: true,
      message: "OTP dispatched successfully.",
    });

  } catch (error) {
    logger.error("Send OTP Error:", error);
    return res.status(500).json({ success: false, error: error.message });
  }
});

// Verify OTP, Save to Redis & Database with Device Key Validation
router.post('/verify-otp', async (req, res) => {
  const { phone, code, deviceKey, country } = req.body;

  if (!phone || !code) {
    return res.status(400).json({ error: "Phone number and code are required." });
  }

  try {
    const redisKey = `otp:${phone}`;
    const storedCode = await redis.get(redisKey);

    if (!storedCode || storedCode !== code) {
      return res.status(400).json({ success: false, message: "Invalid or expired OTP." });
    }

    const clientIp = (req.headers['x-forwarded-for'] || req.socket.remoteAddress || req.ip || '').toString().split(',')[0].trim();
    const userCountry = country || req.headers['cf-ipcountry'] || 'NG';

    // Check if user exists in database
    let dbUser = await User.findOne({ where: { phone } });

    // 1. Unregistered / First-time user
    if (!dbUser) {
      if (!deviceKey) {
        // Prompt frontend to generate and send deviceKey
        await redis.set(`pending_otp:${phone}`, code, 'EX', 300);
        logger.info(`[Auth] First-time user verified: ${phone}. Setting allowGenerateDeviceKey: true`);
        return res.status(200).json({
          success: true,
          isNewUser: true,
          allowGenerateDeviceKey: true,
          message: "Device key generation required for new registration.",
        });
      }

      // First-time user provided deviceKey -> register user
      dbUser = await User.create({
        phone,
        deviceKey,
        lastIp: clientIp,
        country: userCountry,
        name: `User_${phone.slice(-4)}`,
        email: `${phone.replace(/[^0-9]/g, '')}@streamasap.com`,
        status: 'Active',
        subStatus: 'Free',
        role: 'user',
      });

      await redis.del(redisKey);
      await redis.del(`pending_otp:${phone}`);
      logger.info(`[Auth] Registered first-time user ${phone} bound to deviceKey: ${deviceKey}`);
    } else {
      // 2. Existing User: Check if deviceKey matches database record
      if (dbUser.deviceKey && deviceKey && dbUser.deviceKey !== deviceKey) {
        // Device mismatch! User is logging in from a new/second device.
        await redis.set(`transfer_pending:${phone}`, code, 'EX', 300);
        logger.warn(`[Auth] Device key mismatch for ${phone}. DB Key: ${dbUser.deviceKey}, Incoming: ${deviceKey}`);

        return res.status(200).json({
          success: false,
          transferRequired: true,
          message: "This account is active on another device. Would you like to transfer your session to this device?",
        });
      }

      // Device keys match or initial bind
      if (!dbUser.deviceKey && deviceKey) {
        dbUser.deviceKey = deviceKey;
      }
      dbUser.lastIp = clientIp;
      if (userCountry) dbUser.country = userCountry;
      await dbUser.save();

      await redis.del(redisKey);
      await redis.del(`pending_otp:${phone}`);
      logger.info(`[Auth] User ${phone} verified successfully on deviceKey: ${deviceKey}`);
    }

    const userPayload = {
      id: dbUser.id,
      name: dbUser.name,
      email: dbUser.email,
      phone: dbUser.phone,
      country: dbUser.country,
      status: dbUser.status,
      subStatus: dbUser.subStatus,
      role: dbUser.role,
      deviceKey: dbUser.deviceKey,
      joinDate: dbUser.joinDate,
    };

    await redis.set(`user:session:${dbUser.id}`, JSON.stringify(userPayload), 'EX', 30 * 24 * 60 * 60);

    const token = jwt.sign(
      userPayload,
      process.env.JWT_SECRET || 'secret_key',
      { expiresIn: '30d' }
    );

    return res.status(200).json({
      success: true,
      message: "OTP verified successfully!",
      token,
      user: userPayload,
      isNewUser: !dbUser.createdAt || dbUser.createdAt === dbUser.updatedAt,
    });

  } catch (error) {
    logger.error("Verify OTP Error:", error);
    return res.status(500).json({ success: false, error: error.message });
  }
});

// Transfer Session to New Device & Invalidate Old Device
router.post('/transfer-session', async (req, res) => {
  const { phone, code, deviceKey, country } = req.body;

  if (!phone || !deviceKey) {
    return res.status(400).json({ success: false, message: "Phone and deviceKey are required." });
  }

  try {
    const redisKey = `otp:${phone}`;
    const transferKey = `transfer_pending:${phone}`;
    const storedCode = (await redis.get(transferKey)) || (await redis.get(redisKey));

    if (code && storedCode && storedCode !== code) {
      return res.status(400).json({ success: false, message: "Invalid verification code for transfer." });
    }

    const dbUser = await User.findOne({ where: { phone } });
    if (!dbUser) {
      return res.status(404).json({ success: false, message: "User account not found." });
    }

    const oldDeviceKey = dbUser.deviceKey;
    const clientIp = (req.headers['x-forwarded-for'] || req.socket.remoteAddress || req.ip || '').toString().split(',')[0].trim();

    // Overwrite deviceKey in database with new device's key
    dbUser.deviceKey = deviceKey;
    dbUser.lastIp = clientIp;
    if (country) dbUser.country = country;
    await dbUser.save();

    // Invalidate previous Redis session so old device is instantly logged out
    await redis.del(`user:session:${dbUser.id}`);
    if (oldDeviceKey) {
      await redis.set(`revoked_device:${oldDeviceKey}`, 'transferred', 'EX', 30 * 24 * 60 * 60);
    }

    await redis.del(redisKey);
    await redis.del(transferKey);

    logger.info(`[Auth] Session transferred for ${phone}. Old Device: ${oldDeviceKey} -> New Device: ${deviceKey}`);

    const userPayload = {
      id: dbUser.id,
      name: dbUser.name,
      email: dbUser.email,
      phone: dbUser.phone,
      country: dbUser.country,
      status: dbUser.status,
      subStatus: dbUser.subStatus,
      role: dbUser.role,
      deviceKey: dbUser.deviceKey,
      joinDate: dbUser.joinDate,
    };

    await redis.set(`user:session:${dbUser.id}`, JSON.stringify(userPayload), 'EX', 30 * 24 * 60 * 60);

    const token = jwt.sign(
      userPayload,
      process.env.JWT_SECRET || 'secret_key',
      { expiresIn: '30d' }
    );

    return res.status(200).json({
      success: true,
      message: "Session successfully transferred to this device!",
      token,
      user: userPayload,
    });
  } catch (error) {
    logger.error("Transfer Session Error:", error);
    return res.status(500).json({ success: false, error: error.message });
  }
});

// Validate Active Session (Checks for single-device validity)
router.get('/validate-session', async (req, res) => {
  try {
    const authHeader = req.headers.authorization;
    const incomingDeviceKey = req.headers['x-device-key'] || req.query.deviceKey;

    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      return res.status(401).json({ success: false, message: 'Missing token' });
    }

    const token = authHeader.split(' ')[1];
    let decoded;
    try {
      decoded = jwt.verify(token, process.env.JWT_SECRET || 'secret_key');
    } catch (e) {
      return res.status(401).json({ success: false, message: 'Invalid or expired token' });
    }

    const dbUser = await User.findByPk(decoded.id);
    if (!dbUser) {
      return res.status(401).json({ success: false, message: 'User not found' });
    }

    // Check if device key is revoked or does not match current active deviceKey in DB
    if (incomingDeviceKey && dbUser.deviceKey && dbUser.deviceKey !== incomingDeviceKey) {
      return res.status(401).json({
        success: false,
        sessionTransferred: true,
        message: 'Your session was transferred to another device. Please log in again.',
      });
    }

    return res.status(200).json({
      success: true,
      valid: true,
      subStatus: dbUser.subStatus,
    });
  } catch (error) {
    logger.error('Validate Session Error:', error);
    return res.status(500).json({ success: false, error: error.message });
  }
});

// Update Subscription Status (e.g. Free)
router.patch('/subscription-status', async (req, res) => {
  try {
    const { phone, subStatus } = req.body;

    if (!phone) {
      return res.status(400).json({ success: false, message: 'Phone number is required.' });
    }

    const dbUser = await User.findOne({ where: { phone } });
    if (!dbUser) {
      return res.status(404).json({ success: false, message: 'User not found.' });
    }

    dbUser.subStatus = subStatus || 'Free';
    await dbUser.save();

    logger.info(`[Subscription] Updated subStatus for ${phone} to: ${dbUser.subStatus}`);

    // Update Redis session
    const sessionKey = `user:session:${dbUser.id}`;
    const cached = await redis.get(sessionKey);
    if (cached) {
      const sessionData = JSON.parse(cached);
      sessionData.subStatus = dbUser.subStatus;
      await redis.set(sessionKey, JSON.stringify(sessionData), 'EX', 30 * 24 * 60 * 60);
    }

    return res.status(200).json({
      success: true,
      message: `Subscription status set to ${dbUser.subStatus}`,
      subStatus: dbUser.subStatus,
    });
  } catch (error) {
    logger.error('Update Subscription Status Error:', error);
    return res.status(500).json({ success: false, error: error.message });
  }
});

// Personalization Profile Update
router.patch('/profile1', async (req, res) => {
  try {
    const { phone, name } = req.body;

    if (!phone) {
      return res.status(400).json({ success: false, message: 'Phone number required' });
    }

    let user = await User.findOne({ where: { phone } });
    if (!user) {
      return res.status(404).json({ success: false, message: 'User not found' });
    }

    if (name) {
      user.name = name;
      await user.save();
    }

    const sessionKey = `session:${phone}`;
    const existingSession = await redis.get(sessionKey);

    let sessionData = existingSession ? JSON.parse(existingSession) : {};
    sessionData = {
      ...sessionData,
      id: user.id,
      phone: user.phone,
      name: user.name,
      joinDate: user.joinDate,
      updatedAt: new Date().toISOString(),
    };

    await redis.set(sessionKey, JSON.stringify(sessionData), 'EX', 30 * 24 * 60 * 60);

    return res.status(200).json({
      success: true,
      user: {
        id: user.id,
        phone: user.phone,
        name: user.name,
        email: user.email,
        joinDate: user.joinDate,
      },
    });
  } catch (error) {
    logger.error('Error updating profile:', error);
    return res.status(500).json({ success: false, message: 'Server error updating profile' });
  }
});

export default router;
