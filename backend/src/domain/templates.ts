import type { PendingAction, SupportedLanguage } from "./intents.js";

export function normalizeInitialLanguage(
  preferredLanguage?: string | null
): SupportedLanguage {
  if (
    preferredLanguage === "en" ||
    preferredLanguage === "hi" ||
    preferredLanguage === "hinglish" ||
    preferredLanguage === "ta"
  ) {
    return preferredLanguage;
  }
  // Never infer language from city; use neutral English default when unknown.
  return "en";
}

export function buildOpeningMessage(params: {
  reasonCode: string;
  courierRemark?: string | null;
  brand: string;
  language: SupportedLanguage;
}): string {
  const { reasonCode, courierRemark, brand, language } = params;
  const remarkLower = (courierRemark ?? "").toLowerCase();

  if (reasonCode === "ADDRESS_ISSUE") {
    const subHint = remarkLower.includes("pincode")
      ? "pincode"
      : remarkLower.includes("landmark")
        ? "landmark"
        : "house number and landmark";
    if (language === "hi") {
      return `नमस्ते! आपका ${brand} ऑर्डर पता समस्या (${subHint}) के कारण डिलीवर नहीं हो सका। कृपया पूरा पता (मकान नंबर, नजदीकी लैंडमार्क और 6 अंकों का पिनकोड) साझा करें।`;
    }
    if (language === "hinglish") {
      return `Namaste! Aapka ${brand} order address issue (${subHint}) ki wajah se deliver nahi ho paaya. Please apna complete address (house number, landmark aur 6-digit pincode) share karein.`;
    }
    if (language === "ta") {
      return `வணக்கம்! உங்கள் ${brand} ஆர்டர் முகவரி சிக்கல் (${subHint}) காரணமாக டெலிவரி செய்ய முடியவில்லை. தயவுசெய்து வீட்டு எண், அடையாளம் (landmark) மற்றும் 6 இலக்க பின்கோடை பகிரவும்.`;
    }
    return `Hi! Your ${brand} delivery could not be completed due to an address issue (${subHint}). Please share your full address including house/flat number, nearby landmark, and 6-digit pincode.`;
  }

  if (reasonCode === "COD_NOT_READY") {
    if (language === "hi") {
      return `नमस्ते! आपका ${brand} COD ऑर्डर नकद उपलब्ध न होने के कारण डिलीवर नहीं हो सका। क्या आप ऑनलाइन भुगतान (प्रीपेड लिंक) से भुगतान करना चाहेंगे या पुनः प्रयास शेड्यूल करें?`;
    }
    if (language === "hinglish") {
      return `Namaste! Aapka ${brand} COD order cash ready na hone ki wajah se deliver nahi hua. Kya aap online payment link chahenge ya delivery reschedule karein?`;
    }
    if (language === "ta") {
      return `வணக்கம்! உங்கள் ${brand} COD ஆர்டர் பணம் தயாராக இல்லாததால் டெலிவரி செய்யப்படவில்லை. ஆன்லைனில் செலுத்த விருப்பமா அல்லது மறு டெலிவரி தேதி வேண்டுமா?`;
    }
    return `Hi! Your ${brand} COD delivery could not be completed because cash was not ready. Would you like to pay online via a payment link or reschedule delivery?`;
  }

  if (reasonCode === "CUSTOMER_REFUSED") {
    if (language === "hi") {
      return `नमस्ते! डिलीवरी पार्टनर ने बताया कि आपका ${brand} ऑर्डर दरवाजे पर अस्वीकार किया गया। क्या आप इसे पुनः डिलीवर करवाना चाहते हैं या ऑर्डर रद्द (रिटर्न) करना चाहते हैं?`;
    }
    if (language === "hinglish") {
      return `Namaste! Courier ne bataya ki aapka ${brand} order accept nahi kiya gaya. Kya aap reattempt chahte hain ya order cancel/return karna chahte hain?`;
    }
    if (language === "ta") {
      return `வணக்கம்! உங்கள் ${brand} ஆர்டர் டெலிவரியின்போது ஏற்கப்படவில்லை என தெரிவிக்கப்பட்டது. மறு முயற்சி செய்யலாமா அல்லது ஆர்டரை ரத்து செய்ய வேண்டுமா?`;
    }
    return `Hi! Our courier noted your ${brand} order was refused at the door. Would you like to schedule a reattempt or confirm cancellation/return?`;
  }

  if (reasonCode === "FUTURE_DELIVERY_REQUESTED") {
    if (language === "hi") {
      return `नमस्ते! आपने अपने ${brand} ऑर्डर के लिए बाद में डिलीवरी का अनुरोध किया था। कृपया अगले 3 दिनों में (रविवार छोड़कर) तारीख और समय स्लॉट (सुबह/दोपहर/शाम) बताएं।`;
    }
    if (language === "hinglish") {
      return `Namaste! Aapne apne ${brand} order ke liye baad mein delivery maangi thi. Please agle 3 din mein (Sunday chhodkar) date aur slot (morning/afternoon/evening) batayein.`;
    }
    if (language === "ta") {
      return `வணக்கம்! உங்கள் ${brand} ஆர்டரை பின்னர் டெலிவரி செய்ய கேட்டுள்ளீர்கள். அடுத்த 3 நாட்களில் (ஞாயிறு தவிர) தேதி மற்றும் நேரம் (காலை/மதியம்/மாலை) தெரிவிக்கவும்.`;
    }
    return `Hi! You requested a later delivery for your ${brand} order. Please share your preferred date (today to 3 days ahead, excluding Sunday) and slot (morning, afternoon, or evening).`;
  }

  // Default: CUSTOMER_NOT_REACHABLE or other
  if (language === "hi") {
    return `नमस्ते! आपका ${brand} ऑर्डर डिलीवरी के लिए संपर्क न हो पाने के कारण रुका है। कृपया डिलीवरी के लिए अगले 3 दिनों में (रविवार छोड़कर) तारीख और समय स्लॉट (सुबह/दोपहर/शाम) बताएं।`;
  }
  if (language === "hinglish") {
    return `Namaste! Aapka ${brand} order delivery ke liye call connect na hone ki wajah se fail hua. Please agle 3 din mein (Sunday chhodkar) date aur slot (morning/afternoon/evening) batayein.`;
  }
  if (language === "ta") {
    return `வணக்கம்! உங்கள் ${brand} ஆர்டர் தொடர்பு கொள்ள முடியாததால் டெலிவரி செய்யப்படவில்லை. அடுத்த 3 நாட்களில் (ஞாயிறு தவிர) தேதி மற்றும் நேரம் (காலை/மதியம்/மாலை) தெரிவிக்கவும்.`;
  }
  return `Hi! We could not reach you for your ${brand} delivery. Would you like to schedule a reattempt (today to 3 days ahead, excluding Sunday; morning/afternoon/evening)?`;
}

export function buildReminderMessage(
  language: SupportedLanguage,
  brand: string
): string {
  if (language === "hi") {
    return `अनुस्मारक: आपका ${brand} ऑर्डर अभी भी डिलीवरी के लिए प्रतीक्षारत है। कृपया अपनी पसंदीदा तारीख/समय या अपडेट साझा करें।`;
  }
  if (language === "hinglish") {
    return `Reminder: Aapka ${brand} order abhi bhi pending hai. Please apna preferred delivery slot ya update share karein.`;
  }
  if (language === "ta") {
    return `நினைவூட்டல்: உங்கள் ${brand} ஆர்டர் இன்னும் நிலுவையில் உள்ளது. தயவுசெய்து உங்கள் டெலிவரி விவரங்களை பகிரவும்.`;
  }
  return `Reminder: Your ${brand} delivery is still pending. Please reply with your preferred next step so we can assist you.`;
}

export function buildOptOutConfirmation(language: SupportedLanguage): string {
  if (language === "hi") {
    return "आपने ऑप्ट-आउट कर लिया है। हम आपको आगे कोई स्वचालित संदेश नहीं भेजेंगे।";
  }
  if (language === "hinglish") {
    return "Aapko opt-out kar diya gaya hai. Ab aapko aage koi automated message nahi bheja jayega.";
  }
  if (language === "ta") {
    return "நீங்கள் விருப்ப விலகல் (opt-out) செய்துள்ளீர்கள். இனி உங்களுக்கு தானியங்கி செய்திகள் அனுப்பப்படாது.";
  }
  return "You have been opted out. We will not send any further automated messages.";
}

export function buildClosePolitelyMessage(language: SupportedLanguage): string {
  if (language === "hi") {
    return "असुविधा के लिए खेद है। यदि आपको सहायता चाहिए तो हमारी सहायता टीम आपकी मदद के लिए उपलब्ध है। धन्यवाद।";
  }
  if (language === "hinglish") {
    return "Inconvenience ke liye maafi chahte hain. Agar aapko madad chahiye toh hamari ops team available hai. Dhanyavaad.";
  }
  if (language === "ta") {
    return "சிரமத்திற்கு வருந்துகிறோம். உதவி தேவைப்பட்டால் எங்கள் வாடிக்கையாளர் சேவை குழுவை தொடர்பு கொள்ளலாம். நன்றி.";
  }
  return "Sorry for the inconvenience. If you still need assistance with your shipment, our support team is available to help. Thank you.";
}

export function buildNoPromiseMessage(language: SupportedLanguage): string {
  if (language === "hi") {
    return "मैं किसी छूट या रिफंड का वादा नहीं कर सकता। कृपया बताएं कि क्या आप पुनः डिलीवरी शेड्यूल करना चाहते हैं या ऑर्डर वापस (रिटर्न) करना चाहते हैं।";
  }
  if (language === "hinglish") {
    return "Main discount ya refund ka promise nahi kar sakta. Please batayein kya aap reattempt schedule karna chahenge ya order return karna chahte hain?";
  }
  if (language === "ta") {
    return "தள்ளுபடி அல்லது பணம் திரும்பப் பெறுவது குறித்து நான் உறுதியளிக்க முடியாது. மறு டெலிவரி செய்யலாமா அல்லது ஆர்டரை திருப்பி அனுப்பலாமா என தெரிவிக்கவும்.";
  }
  return "I cannot promise a discount or refund. Please let me know if you would like to schedule a delivery reattempt or return the shipment.";
}

export function buildRedirectMessage(language: SupportedLanguage): string {
  if (language === "hi") {
    return "मैं केवल आपकी डिलीवरी सहायता के लिए यहाँ हूँ। कृपया बताएं कि आप अपने ऑर्डर की डिलीवरी के लिए क्या आगे कदम चाहते हैं।";
  }
  if (language === "hinglish") {
    return "Main sirf aapki delivery help ke liye hoon. Please batayein aap apne order ki delivery ke liye kya step chahte hain?";
  }
  if (language === "ta") {
    return "உங்கள் ஆர்டர் டெலிவரி குறித்து மட்டுமே நான் உதவ முடியும். உங்கள் டெலிவரிக்கான அடுத்த கட்டத்தை தெரிவிக்கவும்.";
  }
  return "I can only assist with your pending delivery. Please let me know how you would like to proceed with your shipment.";
}

export function buildEscalationMessage(language: SupportedLanguage): string {
  if (language === "hi") {
    return "मैं इस अनुरोध को हमारी ऑपरेशंस टीम को सौंप रहा हूँ ताकि वे आपकी सहायता कर सकें।";
  }
  if (language === "hinglish") {
    return "Main yeh request hamari operations team ko forward kar raha hoon taaki woh aapki help kar sakein.";
  }
  if (language === "ta") {
    return "உங்களுக்கு உதவ எங்கள் செயல்பாட்டு குழுவிற்கு இந்த கோரிக்கையை அனுப்புகிறேன்.";
  }
  return "I am escalating your request to our operations team so an agent can assist you directly.";
}

export function buildLanguageClarificationMessage(): string {
  return "Could you please reply in English, Hindi, Hinglish, or Tamil so I can assist with your delivery?";
}

export function buildWritebackConfirmedMessage(
  action: PendingAction,
  language: SupportedLanguage,
  externalRef?: Record<string, unknown> | null
): string {
  switch (action.action) {
    case "reattempt": {
      if (language === "hi") {
        return `आपकी पुनः डिलीवरी ${action.date} (${action.slot}) के लिए कन्फर्म हो गई है।`;
      }
      if (language === "hinglish") {
        return `Aapka reattempt ${action.date} (${action.slot}) ke liye confirm ho gaya hai.`;
      }
      if (language === "ta") {
        return `உங்கள் மறு டெலிவரி ${action.date} (${action.slot}) அன்று உறுதி செய்யப்பட்டது.`;
      }
      return `Your reattempt has been scheduled for ${action.date} (${action.slot}).`;
    }
    case "address_update": {
      if (language === "hi") {
        return `आपका अपडेटेड पता (${action.line1}, ${action.pincode}) सिस्टम में दर्ज हो गया है।`;
      }
      if (language === "hinglish") {
        return `Aapka updated address (${action.line1}, ${action.pincode}) system mein update ho gaya hai.`;
      }
      if (language === "ta") {
        return `உங்கள் புதிய முகவரி (${action.line1}, ${action.pincode}) புதுப்பிக்கப்பட்டது.`;
      }
      return `Your updated address (${action.line1}, ${action.pincode}) has been saved in our system.`;
    }
    case "prepaid": {
      const paymentLink =
        externalRef &&
        typeof externalRef.payment_link === "string" &&
        externalRef.payment_link.trim().length > 0
          ? externalRef.payment_link.trim()
          : null;
      if (!paymentLink) {
        if (language === "hi") {
          return "आपका प्रीपेड अनुरोध लंबित है। हमारी ऑपरेशंस टीम जल्द ही आपको भुगतान लिंक साझा करेगी।";
        }
        if (language === "hinglish") {
          return "Aapka prepaid request pending hai. Hamari operations team jald hi payment link share karegi.";
        }
        if (language === "ta") {
          return "உங்கள் ஆன்லைன் கட்டண கோரிக்கை நிலுவையில் உள்ளது. எங்கள் குழு விரைவில் கட்டண இணைப்பை பகிரும்.";
        }
        return "Your prepaid request is pending. Our operations team will share the payment link shortly.";
      }
      if (language === "hi") {
        return `आपका ऑनलाइन भुगतान लिंक जनरेट हो गया है (भुगतान अभी लंबित है)। कृपया इस लिंक से भुगतान पूरा करें: ${paymentLink}`;
      }
      if (language === "hinglish") {
        return `Aapka online payment link generate ho gaya hai (payment abhi pending hai). Please is link se pay karein: ${paymentLink}`;
      }
      if (language === "ta") {
        return `உங்கள் ஆன்லைன் கட்டண இணைப்பு உருவாக்கப்பட்டது (கட்டணம் இன்னும் நிலுவையில் உள்ளது). இந்த இணைப்பின் மூலம் செலுத்தவும்: ${paymentLink}`;
      }
      return `Your prepaid payment link has been generated (payment is pending until completed). Please complete payment here: ${paymentLink}`;
    }
    case "rto": {
      if (language === "hi") {
        return "आपका ऑर्डर रद्द करके वापस भेजने (RTO) का अनुरोध दर्ज कर लिया गया है।";
      }
      if (language === "hinglish") {
        return "Aapka order cancel aur return (RTO) confirm kar diya gaya hai.";
      }
      if (language === "ta") {
        return "உங்கள் ஆர்டர் ரத்து மற்றும் திருப்பி அனுப்புதல் (RTO) உறுதி செய்யப்பட்டது.";
      }
      return "Your shipment cancellation and return (RTO) has been confirmed.";
    }
  }
}
