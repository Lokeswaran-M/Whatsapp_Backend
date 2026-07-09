const { getSocket } = require("../services/whatsappService");

const sendMessage = async (req, res) => {
  try {
    const { number, message } = req.body;

    console.log("Request Body:", req.body);

    const sock = getSocket();

    console.log("Socket User:", sock?.user);

    if (!sock || !sock.user) {
      return res.status(400).json({
        success: false,
        message: "WhatsApp is not connected",
      });
    }

    await sock.sendMessage(
      `${number}@s.whatsapp.net`,
      {
        text: message,
      }
    );

    res.json({
      success: true,
      message: "Message sent successfully",
    });

  } catch (error) {
    console.error("SEND ERROR:", error);

    res.status(500).json({
      success: false,
      message: error.message,
      error: error,
    });
  }
};

module.exports = {
    sendMessage
};