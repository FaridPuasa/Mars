const express = require("express")
const passport = require("passport");
const initializePassport = require("./passport");
const session = require("express-session");
const flash = require("express-flash");
const override = require("method-override");
const { Pool } = require("pg");
const PgSession = require("connect-pg-simple")(session);
var builder = require('xmlbuilder');
let fs = require('fs');

initializePassport(passport);
const app = express()

require("dotenv").config();

const bcrypt = require("bcryptjs");

// Postgres-only data access - fully cut over from Mongo 2026-09-18. See
// postgresMars.js/postgresMarsDeclaration.js's headers for the parity
// check this was based on.
const db = require("./postgresMars");
const declarationsDb = require("./postgresMarsDeclaration");

app.set("view-engine", "ejs")
app.use(express.urlencoded({ extended: false }))

app.use((req, res, next) => {
  if (req.headers["x-forwarded-proto"] !== "https" && process.env.NODE_ENV === "production") {
    return res.redirect(`https://${req.headers.host}${req.url}`);
  }
  next();
});

app.use(flash());
const sessionPool = new Pool({ connectionString: process.env.DATABASE_URL, ssl: { rejectUnauthorized: false } });
app.use(
  session({
    store: new PgSession({ pool: sessionPool, schemaName: "mars", tableName: "session", createTableIfMissing: false }),
    secret: process.env.SECRET,
    resave: false, // if nothing is changed dont resave
    saveUninitialized: false, // dont save empty value in session
    //proxy: true,
    cookie: { secure: false }
  })
);
app.use(passport.initialize());
app.use(passport.session());

//using files in public folder
app.use(express.static(__dirname + '/public'));

//set name into session post login
app.use(function(req, res, next) {
  if (req.user){
    res.locals.username = req.user;
  }
  else{
    console.log("Not logged in")
  }
  next(); 
});

function requireLogin(req, res, next) {
      if (req.isAuthenticated()) {
        return next();
      }
      res.redirect("/login");
}   

function requireAdmin(req, res, next) {
  if (req.isAuthenticated() && req.user.designation === "Admin") {
    return next();
  }
  req.flash("error", "Only an Admin can do that.");
  res.redirect("back");
}

function requireLogout(req, res, next) {
  if (!req.isAuthenticated()) {
    return next();
  }
  res.redirect("/");
}  

app.use(override("_method"));




const renderSingleWindowList = async (req, res) => {
  const user = await db.findAllUsers();
  const { invoiceNo, importer, vessel, country, agent, dateFrom, dateTo, mine } = req.query;

  const declaration3 = await declarationsDb.findAllDeclarationsForList({
    invoiceNo, importer, vessel, country, agent, dateFrom, dateTo,
    postedBy: mine === "1" ? req.user.email : undefined,
  });
  const iso_countrycodes = await db.findAllCountryCodes();
  res.render("bdnsw.ejs", {
    user: user,
    declaration3: declaration3,
    iso_countrycodes: iso_countrycodes,
    filters: { invoiceNo: invoiceNo || "", importer: importer || "", vessel: vessel || "", country: country || "", agent: agent || "", dateFrom: dateFrom || "", dateTo: dateTo || "", mine: mine || "" }
  })
};

app.get("/", requireLogin, renderSingleWindowList)

app.get("/register", (req, res) => {
    res.render("register.ejs")
})

app.post("/register", async (req, res) => {
    const { 
      name, 
      email, 
      password, 
      phone,
      idType,
      icNo,
      icColor,
      designation,
    } = req.body;
    try {
      let user = await db.findUserByEmail(req.body.email);
      if (user) {
        return res.status(400).json({ error: "User already exists" });
      }
      const hashedPassword = await bcrypt.hash(password, 10);
      await db.createUser({ name, email, password: hashedPassword, phone, idType, icNo, icColor, designation });
      res.redirect("/login");
    } catch (error) {
      console.log(error);
    }
});

app.get("/login", requireLogout, (req, res) => {
    res.render("login.ejs")
})

app.post("/login",
    passport.authenticate("local", {
      successRedirect: "/",
      failureRedirect: "/login",
      failureFlash: true,
    }),
);

app.get("/bdnsw", requireLogin, renderSingleWindowList)

app.get("/bdnswadd", requireLogin, async (req, res) => {
  const declaration3 = await declarationsDb.findAllDeclarationsForList();
  const port_code = await db.findAllPortCodes();
  const consignee = await db.findAllConsigneesUnpaginated();
  const iso_countrycodes = await db.findAllCountryCodes();
  res.render("bdnswadd.ejs", {declaration3: declaration3, port_code: port_code, consignee: consignee, iso_countrycodes: iso_countrycodes})
})


app.get("/bdnswedit/(:id)", requireLogin, async (req, res) => {
  const user = await db.findAllUsers();
  const declaration3 = await declarationsDb.findDeclarationById(req.params.id);
  const port_code = await db.findAllPortCodes();
  const consignee = await db.findAllConsigneesUnpaginated();
  const iso_countrycodes = await db.findAllCountryCodes();
  res.render("bdnswedit.ejs", {user: user, declaration3: declaration3, port_code: port_code, consignee: consignee, iso_countrycodes: iso_countrycodes});
});

//edit profile
app.get("/profile", requireLogin, async (req, res) => {
  const user = await db.findAllUsers();
  res.render("profile.ejs", {user: user})
})

app.post("/profileupdate", requireLogin, async (req, res) => {
  const { name, phone, idType, icNo, icColor, designation, currentPassword, newPassword, confirmNewPassword } = req.body;

  if (!name?.trim()) {
    req.flash("error", "Name is required.");
    return res.redirect("/profile");
  }

  if ((designation || "").trim() === "Admin" && req.user.designation !== "Admin") {
    req.flash("error", "You cannot set your own designation to Admin.");
    return res.redirect("/profile");
  }

  const update = { name, idType, icNo, icColor, phone, designation };

  if (newPassword || confirmNewPassword) {
    if (!currentPassword || !newPassword || !confirmNewPassword) {
      req.flash("error", "To change your password, fill in current password, new password and confirmation.");
      return res.redirect("/profile");
    }
    if (newPassword !== confirmNewPassword) {
      req.flash("error", "New password and confirmation do not match.");
      return res.redirect("/profile");
    }
    const user = await db.findUserById(req.user._id);
    const isMatch = await bcrypt.compare(currentPassword, user.password);
    if (!isMatch) {
      req.flash("error", "Current password is incorrect.");
      return res.redirect("/profile");
    }
    update.password = await bcrypt.hash(newPassword, 10);
  }

  const updatedUser = await db.updateUser(req.user._id, update);
  res.redirect("/profile");
});

//declaration3 POST

//bdnswadd's post
app.post("/declaration3", requireLogin, async (req, res) => {

  const { 
    dateGranted,
    departureDate,
    cept,
    ceptFormNo,
    ceptDate,

    //Procedure
    customsProcedure,
    customsProcedureCode,
    prevProcedure,
    prevProcedureCode,
    dutiableIndicator,
    dutiableIndicatorCode,
    clearanceStation,
    clearanceStationCode,

    //Exporter
    exporterName,
    exporterAddress,
    exporterRegistration,
    exporterCountry,
    exporterPhone,
    exporterPostal,
    exporterTransport,
    
    //Importer
    importerType,
    regTraderCoyRegNo,
    importerName,
    importerAddress,
    importerRegistration,
    importerIdType,
    importerICColor,
    importerPhone,
    importerPostal,

    //Agent
    agentName,
    agentAddress,
    agentRegistration,
    agentPhone,
    agentPostal,

    //Transport
    arrivalDate,
    containerNo,
    vesselNo,
    vesselName,
    bldoawb,
    hbhawb,
    countryShipment,
    countryShipmentCode,
    countryDestination,
    countryDestinationCode,
    portOfEntry,
    portOfEntryCode,
    portOfDischarge,
    portOfDischargeCode,
    placeRelease,
    placeReleaseCode,
    placeReceipt,
    placeReceiptCode,

    //SupportingDocuments
    exchangeCurrency,
    exchangeRate,
    prevDeclarationNo,
    dutyExem,
    portOfExit,
    portOfExitCode,

    //TemporaryImport
    typeOfApplication,
    grantedPeriod,
    estDateOfExport,
    placeExport,
    projectName,
    projectDateFrom,
    projectDateTo,
  
    //Transit
    modeTransport,
    meanTransport,
    officeDeptFirst,
    officeDeptFirstCode,
    officeDeptLast,
    officeDeptLastCode,
    officeDeptSecond,
    officeDeptSecondCode,
    officeDeptThird,
    officeDeptThirdCode,

    //SecurityDeposit
    depositType,
    depositAmount,
    bankGuaranteeAmount,
    bankGuaranteeNo,
    bankName,
    bankCode,

    //DeclarationGoods
    totalGrossWeight,
    grossWeightUnit,
    totalPackagesNo,
    packageNoUnit,
    totalInvoiceAmount,
    invoiceCurrency,
    invoiceRate,
    invoiceInsuranceType,
    insuranceAmount,
    insuranceCurrency,
    insuranceRate,
    freightType,
    freightCharge,
    freightCurrency,
    freightRate,
    otherCharges,
    otherChargesType,
    remarks,

    //Declarant
    declarantName,
    declarantID,
    declarantICNo,
    declarantICColor,
    declarantDesignation,

    //Other
    declarationDate,
    shippingMark,
    postedBy,
    
    //Invoice
    invoiceNo,
    invoiceDate,
    invoiceTerm,
    invoiceCCY,
    invoiceAmount,
    invoiceFreightCCY,
    invoiceFreightAmount,
    invoiceInsuranceCCY,
    invoiceInsuranceAmount,
    invoiceOtherCharges,

    //Goods
    goodsSerialNo,
    goodsPackageNo,
    goodsPackageUnit,
    countryOrigin,
    countryCode,
    hsCode,
    subCode,
    goodsDescription,
    goodsC,
    goodsUnit,
    goodsCode,
    goodsQuantity,
    goodsWeight,
    goodsAmount,
    goodsCIF,
    goodsDuty,
    goodsDutyAmount,
    goodsLNo,
    goodsShippingMark,
    goodsContainerNo,
    goodsInvoiceNo,
    goodsControl,
    goodsImportDuty,
    goodsExciseDuty,
    permitApplicationType,
    permitNo,
    permitExpiryDate,
    permitIssuedBy,

    //Containers
    containerNumber,
    containerType,
    cargoStatus,
    sealNumber,
    containerWeight,
    containerWeightUOM,

  } = req.body;

  var declarationInvoice = [];
  if(typeof(invoiceNo)=="string"){
    declarationInvoice.push({
      invoiceNo: invoiceNo,
      invoiceDate : invoiceDate,
      invoiceTerm : invoiceTerm,
      invoiceCCY : invoiceCCY,
      invoiceAmount : invoiceAmount,
      invoiceFreightCCY : invoiceFreightCCY,
      invoiceFreightAmount : invoiceFreightAmount,
      invoiceInsuranceCCY : invoiceInsuranceCCY,
      invoiceInsuranceAmount : invoiceInsuranceAmount,
      invoiceOtherCharges : invoiceOtherCharges,

    });
  } else {
    for (var i = 0; i < invoiceNo.length; i++){
      if(invoiceNo[i]) {
        declarationInvoice.push({
          invoiceNo: invoiceNo[i],
          invoiceDate : invoiceDate[i],
          invoiceTerm : invoiceTerm[i],
          invoiceCCY : invoiceCCY[i],
          invoiceAmount : invoiceAmount[i],
          invoiceFreightCCY : invoiceFreightCCY[i],
          invoiceFreightAmount : invoiceFreightAmount[i],
          invoiceInsuranceCCY : invoiceInsuranceCCY[i],
          invoiceInsuranceAmount : invoiceInsuranceAmount[i],
          invoiceOtherCharges : invoiceOtherCharges[i],
    
        });
      }
      
    }
  }
  
  
  

  var declarationGoods = [];
  if(typeof(goodsSerialNo)=="string"){
    declarationGoods.push({
      goodsSerialNo: goodsSerialNo,
      goodsPackageNo: goodsPackageNo,
      goodsPackageUnit: goodsPackageUnit,
      countryOrigin: countryOrigin,
      countryCode: countryCode,
      hsCode: hsCode,
      subCode: subCode,
      goodsDescription: goodsDescription,
      goodsC: goodsC,
      goodsUnit: goodsUnit,
      goodsCode: goodsCode,
      goodsQuantity: goodsQuantity,
      goodsWeight: goodsWeight,
      goodsAmount: goodsAmount,
      goodsCIF: goodsCIF,
      goodsDuty: goodsDuty,
      goodsDutyAmount: goodsDutyAmount,
      goodsLNo: goodsLNo,
      goodsShippingMark: goodsShippingMark,
      goodsContainerNo: goodsContainerNo,
      goodsInvoiceNo: goodsInvoiceNo,
      goodsControl: goodsControl,
      goodsImportDuty: goodsImportDuty,
      goodsExciseDuty: goodsExciseDuty,
      permitApplicationType: permitApplicationType,
      permitNo: permitNo,
      permitExpiryDate: permitExpiryDate,
      permitIssuedBy: permitIssuedBy,

    });
  } else {
    for (var i = 0; i < goodsSerialNo.length; i++){
      if(goodsSerialNo[i]) {
        declarationGoods.push({
          goodsSerialNo: goodsSerialNo[i],
          goodsPackageNo: goodsPackageNo[i],
          goodsPackageUnit: goodsPackageUnit[i],
          countryOrigin: countryOrigin[i],
          countryCode: countryCode[i],
          hsCode: hsCode[i],
          subCode: subCode[i],
          goodsDescription: goodsDescription[i],
          goodsC: goodsC[i],
          goodsUnit: goodsUnit[i],
          goodsCode: goodsCode[i],
          goodsQuantity: goodsQuantity[i],
          goodsWeight: goodsWeight[i],
          goodsAmount: goodsAmount[i],
          goodsCIF: goodsCIF[i],
          goodsDuty: goodsDuty[i],
          goodsDutyAmount: goodsDutyAmount[i],
          goodsLNo: goodsLNo[i],
          goodsShippingMark: goodsShippingMark[i],
          goodsContainerNo: goodsContainerNo[i],
          goodsInvoiceNo: goodsInvoiceNo[i],
          goodsControl: goodsControl[i],
          goodsImportDuty: goodsImportDuty[i],
          goodsExciseDuty: goodsExciseDuty[i],
          permitApplicationType: permitApplicationType ? permitApplicationType[i] : undefined,
          permitNo: permitNo ? permitNo[i] : undefined,
          permitExpiryDate: permitExpiryDate ? permitExpiryDate[i] : undefined,
          permitIssuedBy: permitIssuedBy ? permitIssuedBy[i] : undefined,

        });
      }

    }
  }

  var declarationContainers = [];
  if (containerNumber) {
    if(typeof(containerNumber)=="string"){
      declarationContainers.push({
        containerNumber: containerNumber,
        containerType: containerType,
        cargoStatus: cargoStatus,
        sealNumber: sealNumber,
        containerWeight: containerWeight,
        containerWeightUOM: containerWeightUOM,
      });
    } else {
      for (var i = 0; i < containerNumber.length; i++){
        if(containerNumber[i]) {
          declarationContainers.push({
            containerNumber: containerNumber[i],
            containerType: containerType[i],
            cargoStatus: cargoStatus[i],
            sealNumber: sealNumber[i],
            containerWeight: containerWeight[i],
            containerWeightUOM: containerWeightUOM[i],
          });
        }
      }
    }
  }

  const declarationInput = {
    dateGranted,
    departureDate,
    cept,
    ceptFormNo,
    ceptDate,

    Procedure: {
      customsProcedure,
      customsProcedureCode,
      prevProcedure,
      prevProcedureCode,
      dutiableIndicator,
      dutiableIndicatorCode,
      clearanceStation,
      clearanceStationCode,
    },

    Exporter: {
      exporterName,
      exporterAddress,
      exporterRegistration,
      exporterCountry,
      exporterPhone,
      exporterPostal,
      exporterTransport,
    },

    Importer: {
      importerType,
      regTraderCoyRegNo,
      importerName,
      importerAddress,
      importerRegistration,
      importerIdType,
      importerICColor,
      importerPhone,
      importerPostal,
    },

    Agent: {
      agentName,
      agentAddress,
      agentRegistration,
      agentPhone,
      agentPostal,
    },


    Transport: {
      arrivalDate,
      containerNo,
      vesselNo,
      vesselName,
      bldoawb,
      hbhawb,
      countryShipment,
      countryShipmentCode,
      countryDestination,
      countryDestinationCode,
      portOfEntry,
      portOfEntryCode,
      portOfDischarge,
      portOfDischargeCode,
      placeRelease,
      placeReleaseCode,
      placeReceipt,
      placeReceiptCode,
    },

    SupportingDocuments: {
      exchangeCurrency,
      exchangeRate,
      prevDeclarationNo,
      dutyExem,
      portOfExit,
      portOfExitCode,
    },

    TemporaryImport: {
      typeOfApplication,
      grantedPeriod,
      estDateOfExport,
      placeExport,
      projectName,
      projectDateFrom,
      projectDateTo,
    },
  
    Transit: {
      modeTransport,
      meanTransport,
      officeDeptFirst,
      officeDeptFirstCode,
      officeDeptLast,
      officeDeptLastCode,
      officeDeptSecond,
      officeDeptSecondCode,
      officeDeptThird,
      officeDeptThirdCode,
    },

    SecurityDeposit: {
      depositType,
      depositAmount,
      bankGuaranteeAmount,
      bankGuaranteeNo,
      bankName,
      bankCode,
    },

    DeclarationGoods: {
      totalGrossWeight,
      grossWeightUnit,
      totalPackagesNo,
      packageNoUnit,
      totalInvoiceAmount,
      invoiceCurrency,
      invoiceRate,
      invoiceInsuranceType,
      insuranceAmount,
      insuranceCurrency,
      insuranceRate,
      freightType,
      freightCharge,
      freightCurrency,
      freightRate,
      otherCharges,
      otherChargesType,
      remarks,
    },

    Declarant: {
      declarantName,
      declarantID,
      declarantICNo,
      declarantICColor,
      declarantDesignation,
    },

    declarationDate,
    shippingMark,
    postedBy,

    Invoice: declarationInvoice,
    Goods: declarationGoods,
    Containers: declarationContainers,

  };

  const checkConsignee = await db.findConsigneeByName(importerName);
  if (checkConsignee) {
    await db.updateConsignee(checkConsignee._id, {
      name: importerName,
      address: importerAddress,
      reg: regTraderCoyRegNo,
      ic: importerRegistration,
      icColor: importerICColor,
      telephone: importerPhone,
      postal: importerPostal,
    });
  }
  else {
    await db.createConsignee({
      name: importerName,
      address: importerAddress,
      reg: regTraderCoyRegNo,
      ic: importerRegistration,
      icColor: importerICColor,
      telephone: importerPhone,
      postal: importerPostal,
    });
  }

  if (exporterName?.trim()) {
    await db.upsertConsigneeByName(exporterName, { address: exporterAddress, reg: exporterRegistration, country: exporterCountry, telephone: exporterPhone, postal: exporterPostal });
  }

  if (agentName?.trim()) {
    await db.upsertConsigneeByName(agentName, { address: agentAddress, reg: agentRegistration, telephone: agentPhone, postal: agentPostal });
  }

  await declarationsDb.createDeclaration(declarationInput);

  res.redirect("/bdnsw");

});

//bdnswedit
app.post("/recordsEdit", requireLogin, async (req, res) => {

  const { 
    dateGranted,
    departureDate,
    cept,
    ceptFormNo,
    ceptDate,

    //Procedure
    customsProcedure,
    customsProcedureCode,
    prevProcedure,
    prevProcedureCode,
    dutiableIndicator,
    dutiableIndicatorCode,
    clearanceStation,
    clearanceStationCode,

    //Exporter
    exporterName,
    exporterAddress,
    exporterRegistration,
    exporterCountry,
    exporterPhone,
    exporterPostal,
    exporterTransport,
    
    //Importer
    importerType,
    regTraderCoyRegNo,
    importerName,
    importerAddress,
    importerRegistration,
    importerIdType,
    importerICColor,
    importerPhone,
    importerPostal,

    //Agent
    agentName,
    agentAddress,
    agentRegistration,
    agentPhone,
    agentPostal,

    //Transport
    arrivalDate,
    containerNo,
    vesselNo,
    vesselName,
    bldoawb,
    hbhawb,
    countryShipment,
    countryShipmentCode,
    countryDestination,
    countryDestinationCode,
    portOfEntry,
    portOfEntryCode,
    portOfDischarge,
    portOfDischargeCode,
    placeRelease,
    placeReleaseCode,
    placeReceipt,
    placeReceiptCode,

    //SupportingDocuments
    exchangeCurrency,
    exchangeRate,
    prevDeclarationNo,
    dutyExem,
    portOfExit,
    portOfExitCode,

    //TemporaryImport
    typeOfApplication,
    grantedPeriod,
    estDateOfExport,
    placeExport,
    projectName,
    projectDateFrom,
    projectDateTo,
  
    //Transit
    modeTransport,
    meanTransport,
    officeDeptFirst,
    officeDeptFirstCode,
    officeDeptLast,
    officeDeptLastCode,
    officeDeptSecond,
    officeDeptSecondCode,
    officeDeptThird,
    officeDeptThirdCode,

    //SecurityDeposit
    depositType,
    depositAmount,
    bankGuaranteeAmount,
    bankGuaranteeNo,
    bankName,
    bankCode,

    //DeclarationGoods
    totalGrossWeight,
    grossWeightUnit,
    totalPackagesNo,
    packageNoUnit,
    totalInvoiceAmount,
    invoiceCurrency,
    invoiceRate,
    invoiceInsuranceType,
    insuranceAmount,
    insuranceCurrency,
    insuranceRate,
    freightType,
    freightCharge,
    freightCurrency,
    freightRate,
    otherCharges,
    otherChargesType,
    remarks,

    //Declarant
    declarantName,
    declarantID,
    declarantICNo,
    declarantICColor,
    declarantDesignation,

    //Other
    declarationDate,
    shippingMark,
    postedBy,
    
    //Invoice
    invoiceNo,
    invoiceDate,
    invoiceTerm,
    invoiceCCY,
    invoiceAmount,
    invoiceFreightCCY,
    invoiceFreightAmount,
    invoiceInsuranceCCY,
    invoiceInsuranceAmount,
    invoiceOtherCharges,

    //Goods
    goodsSerialNo,
    goodsPackageNo,
    goodsPackageUnit,
    countryOrigin,
    countryCode,
    hsCode,
    subCode,
    goodsDescription,
    goodsC,
    goodsUnit,
    goodsCode,
    goodsQuantity,
    goodsWeight,
    goodsAmount,
    goodsCIF,
    goodsDuty,
    goodsDutyAmount,
    goodsLNo,
    goodsShippingMark,
    goodsContainerNo,
    goodsInvoiceNo,
    goodsControl,
    goodsImportDuty,
    goodsExciseDuty,
    permitApplicationType,
    permitNo,
    permitExpiryDate,
    permitIssuedBy,

    //Containers
    containerNumber,
    containerType,
    cargoStatus,
    sealNumber,
    containerWeight,
    containerWeightUOM,

  } = req.body;

  var declarationInvoice = [];
  if(typeof(invoiceNo)=="string"){
    declarationInvoice.push({
      invoiceNo: invoiceNo,
      invoiceDate : invoiceDate,
      invoiceTerm : invoiceTerm,
      invoiceCCY : invoiceCCY,
      invoiceAmount : invoiceAmount,
      invoiceFreightCCY : invoiceFreightCCY,
      invoiceFreightAmount : invoiceFreightAmount,
      invoiceInsuranceCCY : invoiceInsuranceCCY,
      invoiceInsuranceAmount : invoiceInsuranceAmount,
      invoiceOtherCharges : invoiceOtherCharges,

    });
  } else {
    for (var i = 0; i < invoiceNo.length; i++){
      if(invoiceNo[i]) {
        declarationInvoice.push({
          invoiceNo: invoiceNo[i],
          invoiceDate : invoiceDate[i],
          invoiceTerm : invoiceTerm[i],
          invoiceCCY : invoiceCCY[i],
          invoiceAmount : invoiceAmount[i],
          invoiceFreightCCY : invoiceFreightCCY[i],
          invoiceFreightAmount : invoiceFreightAmount[i],
          invoiceInsuranceCCY : invoiceInsuranceCCY[i],
          invoiceInsuranceAmount : invoiceInsuranceAmount[i],
          invoiceOtherCharges : invoiceOtherCharges[i],
    
        });
      }
      
    }
  }
  
  
  

  var declarationGoods = [];
  if(typeof(goodsSerialNo)=="string"){
    declarationGoods.push({
      goodsSerialNo: goodsSerialNo,
      goodsPackageNo: goodsPackageNo,
      goodsPackageUnit: goodsPackageUnit,
      countryOrigin: countryOrigin,
      countryCode: countryCode,
      hsCode: hsCode,
      subCode: subCode,
      goodsDescription: goodsDescription,
      goodsC: goodsC,
      goodsUnit: goodsUnit,
      goodsCode: goodsCode,
      goodsQuantity: goodsQuantity,
      goodsWeight: goodsWeight,
      goodsAmount: goodsAmount,
      goodsCIF: goodsCIF,
      goodsDuty: goodsDuty,
      goodsDutyAmount: goodsDutyAmount,
      goodsLNo: goodsLNo,
      goodsShippingMark: goodsShippingMark,
      goodsContainerNo: goodsContainerNo,
      goodsInvoiceNo: goodsInvoiceNo,
      goodsControl: goodsControl,
      goodsImportDuty: goodsImportDuty,
      goodsExciseDuty: goodsExciseDuty,
      permitApplicationType: permitApplicationType,
      permitNo: permitNo,
      permitExpiryDate: permitExpiryDate,
      permitIssuedBy: permitIssuedBy,

    });
  } else {
    for (var i = 0; i < goodsSerialNo.length; i++){
      if(goodsSerialNo[i]) {
        declarationGoods.push({
          goodsSerialNo: goodsSerialNo[i],
          goodsPackageNo: goodsPackageNo[i],
          goodsPackageUnit: goodsPackageUnit[i],
          countryOrigin: countryOrigin[i],
          countryCode: countryCode[i],
          hsCode: hsCode[i],
          subCode: subCode[i],
          goodsDescription: goodsDescription[i],
          goodsC: goodsC[i],
          goodsUnit: goodsUnit[i],
          goodsCode: goodsCode[i],
          goodsQuantity: goodsQuantity[i],
          goodsWeight: goodsWeight[i],
          goodsAmount: goodsAmount[i],
          goodsCIF: goodsCIF[i],
          goodsDuty: goodsDuty[i],
          goodsDutyAmount: goodsDutyAmount[i],
          goodsLNo: goodsLNo[i],
          goodsShippingMark: goodsShippingMark[i],
          goodsContainerNo: goodsContainerNo[i],
          goodsInvoiceNo: goodsInvoiceNo[i],
          goodsControl: goodsControl[i],
          goodsImportDuty: goodsImportDuty[i],
          goodsExciseDuty: goodsExciseDuty[i],
          permitApplicationType: permitApplicationType ? permitApplicationType[i] : undefined,
          permitNo: permitNo ? permitNo[i] : undefined,
          permitExpiryDate: permitExpiryDate ? permitExpiryDate[i] : undefined,
          permitIssuedBy: permitIssuedBy ? permitIssuedBy[i] : undefined,

        });
      }

    }
  }

  var declarationContainers = [];
  if (containerNumber) {
    if(typeof(containerNumber)=="string"){
      declarationContainers.push({
        containerNumber: containerNumber,
        containerType: containerType,
        cargoStatus: cargoStatus,
        sealNumber: sealNumber,
        containerWeight: containerWeight,
        containerWeightUOM: containerWeightUOM,
      });
    } else {
      for (var i = 0; i < containerNumber.length; i++){
        if(containerNumber[i]) {
          declarationContainers.push({
            containerNumber: containerNumber[i],
            containerType: containerType[i],
            cargoStatus: cargoStatus[i],
            sealNumber: sealNumber[i],
            containerWeight: containerWeight[i],
            containerWeightUOM: containerWeightUOM[i],
          });
        }
      }
    }
  }

  const declarationInput = {
      dateGranted : dateGranted,
      departureDate : departureDate,
      cept : cept,
      ceptFormNo : ceptFormNo,
      ceptDate : ceptDate,

      Procedure: {
        customsProcedure : customsProcedure,
        customsProcedureCode : customsProcedureCode,
        prevProcedure : prevProcedure,
        prevProcedureCode,
        dutiableIndicator,
        dutiableIndicatorCode,
        clearanceStation,
        clearanceStationCode,
      },

      Exporter: {
        exporterName,
        exporterAddress,
        exporterRegistration,
        exporterCountry,
        exporterPhone,
        exporterPostal,
        exporterTransport,
      },
  
      Importer: {
        importerType : importerType,
        importerName : importerName,
        importerAddress : importerAddress,
        regTraderCoyRegNo : regTraderCoyRegNo,
        importerRegistration : importerRegistration,
        importerIdType : importerIdType,
        importerICColor : importerICColor,
        importerPhone : importerPhone,
        importerPostal : importerPostal,
      },
  
      Agent: {
        agentName,
        agentAddress,
        agentRegistration,
        agentPhone,
        agentPostal,
      },
  
  
      Transport: {
        arrivalDate,
        containerNo,
        vesselNo,
        vesselName,
        bldoawb,
        hbhawb,
        countryShipment,
        countryShipmentCode,
        countryDestination,
        countryDestinationCode,
        portOfEntry,
        portOfEntryCode,
        portOfDischarge,
        portOfDischargeCode,
        placeRelease,
        placeReleaseCode,
        placeReceipt,
        placeReceiptCode,
      },
  
      SupportingDocuments: {
        exchangeCurrency,
        exchangeRate,
        prevDeclarationNo,
        dutyExem,
        portOfExit,
        portOfExitCode,
      },
  
      TemporaryImport: {
        typeOfApplication,
        grantedPeriod,
        estDateOfExport,
        placeExport,
        projectName,
        projectDateFrom,
        projectDateTo,
      },
    
      Transit: {
        modeTransport,
        meanTransport,
        officeDeptFirst,
        officeDeptFirstCode,
        officeDeptLast,
        officeDeptLastCode,
        officeDeptSecond,
        officeDeptSecondCode,
        officeDeptThird,
        officeDeptThirdCode,
      },
  
      SecurityDeposit: {
        depositType,
        depositAmount,
        bankGuaranteeAmount,
        bankGuaranteeNo,
        bankName,
        bankCode,
      },
  
      DeclarationGoods: {
        totalGrossWeight,
        grossWeightUnit,
        totalPackagesNo,
        packageNoUnit,
        totalInvoiceAmount,
        invoiceCurrency,
        invoiceRate,
        invoiceInsuranceType,
        insuranceAmount,
        insuranceCurrency,
        insuranceRate,
        freightType,
        freightCharge,
        freightCurrency,
        freightRate,
        otherCharges,
        otherChargesType,
        remarks,
      },
  
      Declarant: {
        declarantName,
        declarantID,
        declarantICNo,
        declarantICColor,
        declarantDesignation,
      },
  
      declarationDate,
      shippingMark,
      postedBy,
  
      Invoice: declarationInvoice,
      Goods: declarationGoods,
      Containers: declarationContainers,

  };

  await declarationsDb.updateDeclaration(req.body._id, declarationInput);

  const checkConsignee = await db.findConsigneeByName(importerName);
  if (checkConsignee) {
    await db.updateConsignee(checkConsignee._id, {
      name: importerName,
      address: importerAddress,
      reg: regTraderCoyRegNo,
      ic: importerRegistration,
      icColor: importerICColor,
      telephone: importerPhone,
      postal: importerPostal,
    });
  }
  else {
    await db.createConsignee({
      name: importerName,
      address: importerAddress,
      reg: regTraderCoyRegNo,
      ic: importerRegistration,
      icColor: importerICColor,
      telephone: importerPhone,
      postal: importerPostal,
    });
  }

  if (exporterName?.trim()) {
    await db.upsertConsigneeByName(exporterName, { address: exporterAddress, reg: exporterRegistration, country: exporterCountry, telephone: exporterPhone, postal: exporterPostal });
  }

  if (agentName?.trim()) {
    await db.upsertConsigneeByName(agentName, { address: agentAddress, reg: agentRegistration, telephone: agentPhone, postal: agentPostal });
  }

  res.redirect("/bdnsw");
});

app.post("/declaration3/delete/:id", requireLogin, requireAdmin, async (req, res) => {
  await declarationsDb.deleteDeclaration(req.params.id);
  res.redirect("/bdnsw");
});

app.get("/downloadXML/:id/:invoice", requireLogin, async (req, res) => {
  const selectedInvoice = req.params.invoice;

  const declaration3 = await declarationsDb.findDeclarationById(req.params.id);
  // check country codes (e.g. Singapore. check with db, convert to "SG". Regex i for case insensitive as usually input as caps)
  const iso_countrycodes = await db.findCountryCodeByNameContains(declaration3.Transport.countryShipment);
  const iso_countrycodes2 = await db.findCountryCodeByNameContains(declaration3.Transport.countryDestination);
  const iso_countrycodesExporter = declaration3.Exporter.exporterCountry
    ? await db.findCountryCodeByNameContains(declaration3.Exporter.exporterCountry)
    : null;

  //incase of multiple invoices in one data, get more for XML
  var tempInvoice = [];
  var tempInvoiceAmount = [];
  tempInvoice[0] = declaration3.Goods[0].goodsInvoiceNo;
  tempInvoiceAmount[0] = Number(declaration3.Goods[0].goodsAmount);
  for(var k = 1; k < declaration3.Goods.length; k++){
    if(declaration3.Goods[k].goodsInvoiceNo === declaration3.Goods[k-1].goodsInvoiceNo){
      var a = tempInvoice.length;
      tempInvoiceAmount[a - 1] = tempInvoiceAmount[a - 1] + Number(declaration3.Goods[k].goodsAmount);
    } else {
      var a = tempInvoice.length;
      tempInvoice[a] = declaration3.Goods[k].goodsInvoiceNo;
      tempInvoiceAmount[a] = Number(declaration3.Goods[k].goodsAmount);
    }
  }

  // each invoice's share of the shipment's freight/insurance/other charges, prorated by
  // that invoice's portion of the total invoice amount (matches how multi-invoice
  // declarations are actually split in practice, e.g. BDNSW sample GB02600899).
  var totalTempInvoiceAmount = 0;
  for (var ti = 0; ti < tempInvoiceAmount.length; ti++) {
    totalTempInvoiceAmount += tempInvoiceAmount[ti];
  }

  function findInvoiceOverride(invoiceNo) {
    if (!declaration3.Invoice) return null;
    for (var m = 0; m < declaration3.Invoice.length; m++) {
      if (declaration3.Invoice[m].invoiceNo === invoiceNo) return declaration3.Invoice[m];
    }
    return null;
  }

  //format XML
  //get goods's amount for remarks. goods.
  var totalAmount = 0;
  goodsEntry= '';
  for (var i = 0; i < declaration3.Goods.length; i++) {
    totalAmount = totalAmount + declaration3.Goods[i].goodsAmount;
    goodsEntry = goodsEntry + ".ele('goodsSerialNo').txt(declaration3.Goods[" +i+ "].goodsSerialNo).up() "
  }

  //dutiableIndicator is unrelated to the form's "Mode of Transport" field (which this app's
  //own dutiableIndicator/dutiableIndicatorCode fields actually hold, feeding transportMode
  //below) - every one of 37 real accepted BDNSW submissions checked shows "N" here regardless
  //of transport mode, so it's hardcoded rather than reusing that selection
  var dutiableIndicatorValue = 'N';
  var ceptSchemeIndicatorValue = declaration3.cept === 'cept' ? 'Y' : 'N';
  var dutyExemptIndicatorValue = declaration3.SupportingDocuments.dutyExem === 'Y' ? 'Y' : 'N';
  var hasOverseasTrader = !!(declaration3.Exporter && declaration3.Exporter.exporterName);
  var hasTransitDetails = !!(declaration3.Transit && (declaration3.Transit.modeTransport || declaration3.Transit.meanTransport || declaration3.Transit.officeDeptFirst || declaration3.Transit.officeDeptSecond || declaration3.Transit.officeDeptThird || declaration3.Transit.officeDeptLast));
  var hasTemporaryImportDetails = !!(declaration3.TemporaryImport && declaration3.TemporaryImport.grantedPeriod);

  //IF TRDR
  if(declaration3.Importer.regTraderCoyRegNo){
    var generalNode = builder.create('Declaration', { encoding: 'utf-8' })


      .ele('General')
        .com(' Header Details ')
        .ele('declarationType').txt(declaration3.Procedure.customsProcedure).up()
        .ele('customsProcedure').txt(declaration3.Procedure.customsProcedureCode).up()
        .ele('dutiableIndicator').txt(dutiableIndicatorValue).up()
        .ele('transportMode').txt(declaration3.Procedure.dutiableIndicatorCode).up()
        .ele('countryShipment').txt(iso_countrycodes.alpha2).up()
        .ele('countryDestination').txt(iso_countrycodes2.alpha2).up()
        .ele('portDischarge').txt(declaration3.Transport.portOfDischargeCode).up()
        .ele('portEntry').txt(declaration3.Transport.portOfEntryCode).up()
        .ele('clearanceStationCode').txt(declaration3.Procedure.clearanceStationCode).up()
        .ele('remarks').txt(declaration3.DeclarationGoods.remarks).up()

        .com(' Party Details ')
        .ele('traderType').txt(declaration3.Importer.importerType).up()
        .ele('regTraderCoyRegNo').txt(declaration3.Importer.regTraderCoyRegNo).up()

        .ele('individualTraderICNo').txt(declaration3.Importer.importerRegistration).up()
        .ele('individualTraderIDType').txt(declaration3.Importer.importerIdType || 'IC').up()
        .ele('individualTraderICColour').txt(declaration3.Importer.importerICColor).up()
        .ele('individualAddress').txt(declaration3.Importer.importerAddress).up()
        .ele('traderName').txt(declaration3.Importer.importerName).up()
        .ele('consigneeCompanyRegNo').txt(declaration3.Importer.regTraderCoyRegNo).up()
        .ele('consigneeName').txt(declaration3.Importer.importerName).up();

    if (declaration3.Procedure.prevProcedureCode) {
      generalNode = generalNode.ele('previousCustomsProcedure').txt(declaration3.Procedure.prevProcedureCode).up();
    }
    if (declaration3.SupportingDocuments.prevDeclarationNo) {
      generalNode = generalNode.ele('previousDeclarationNo').txt(declaration3.SupportingDocuments.prevDeclarationNo).up();
    }
    if (hasOverseasTrader) {
      generalNode = generalNode
        .ele('overseasTraderCoyName').txt(declaration3.Exporter.exporterName).up()
        .ele('overseasTraderCoyRegNo').txt(declaration3.Exporter.exporterRegistration || '').up()
        .ele('overseasTraderAddress').txt(declaration3.Exporter.exporterAddress || '').up()
        .ele('overseasTraderCountry').txt((iso_countrycodesExporter && iso_countrycodesExporter.alpha2) || '').up()
        .ele('overseasTraderPostalCode').txt(declaration3.Exporter.exporterPostal || '').up()
        .ele('overseaseTelNo').txt(declaration3.Exporter.exporterPhone || '').up();
    }

    generalNode = generalNode
        .ele('dutyExemptIndicator').txt(dutyExemptIndicatorValue).up()
        .ele('ceptSchemeIndicator').txt(ceptSchemeIndicatorValue).up();

    if (ceptSchemeIndicatorValue === 'Y') {
      if (declaration3.ceptFormNo) generalNode = generalNode.ele('ceptFormNo').txt(declaration3.ceptFormNo).up();
      if (declaration3.ceptDate) generalNode = generalNode.ele('ceptDate').txt(declaration3.ceptDate).up();
    }

    generalNode = generalNode
        .com(' BillOfLadingDetails ')
        .ele('masterBillNo').txt(declaration3.Transport.bldoawb).up();

    if (declaration3.Transport.hbhawb) {
      generalNode = generalNode.ele('houseBillNo').txt(declaration3.Transport.hbhawb).up();
    }

    var root = generalNode
        .ele('vesselFlightVehicleNo').txt(declaration3.Transport.vesselNo).up()
        .ele('vesselName').txt(declaration3.Transport.vesselName).up()
        .ele('vesselFlightArrivalDate').txt(declaration3.Transport.arrivalDate).up()
        .ele('vesselFlightDepartDate').txt(declaration3.departureDate || '').up();

    var hasContainers = declaration3.Containers && declaration3.Containers.length > 0;
    if (hasContainers) {
      root = root.ele('containerTransportIndicator').txt('1').up();
    }

    root = root
        .ele('totalGrossWeight').txt(Number(declaration3.DeclarationGoods.totalGrossWeight || 0).toFixed(3)).up()
        .ele('totalGrossWeightUnit').txt(declaration3.DeclarationGoods.grossWeightUnit).up()
        .ele('totalNoPackages').txt(declaration3.DeclarationGoods.totalPackagesNo).up()
        .ele('totalNoPackagesUnit').txt(declaration3.DeclarationGoods.packageNoUnit).up();

    if (hasContainers) {
      root = root.ele('containerIndicator').txt('Y').up();
    }

    if (hasTemporaryImportDetails) {
      root = root.ele('grantedPeriodMonth').txt(declaration3.TemporaryImport.grantedPeriod).up();
    }

    root = root.com(' TransitDetails ');
    if (hasTransitDetails) {
      root = root
        .ele('transitTransportMode').txt(declaration3.Transit.modeTransport || '').up()
        .ele('transitTransportMeans').txt(declaration3.Transit.meanTransport || '').up();
      if (declaration3.Transit.officeDeptFirst) root = root.ele('transit1stCheckpoint').txt(declaration3.Transit.officeDeptFirst).up();
      if (declaration3.Transit.officeDeptSecond) root = root.ele('transit2ndCheckpoint').txt(declaration3.Transit.officeDeptSecond).up();
      if (declaration3.Transit.officeDeptThird) root = root.ele('transit3ndCheckpoint').txt(declaration3.Transit.officeDeptThird).up();
      if (declaration3.Transit.officeDeptLast) root = root.ele('transitFinalCheckpoint').txt(declaration3.Transit.officeDeptLast).up();
    }

    root = root
        .com(' Guarantee Details ')
        .ele('bgAmount').txt(Number(declaration3.SecurityDeposit.bankGuaranteeAmount || 0).toFixed(2)).up()

      .up();
  }
  // IF INDV
  else {
    var generalNode = builder.create('Declaration', { encoding: 'utf-8' })


      .ele('General')
        .com(' Header Details ')
        .ele('declarationType').txt(declaration3.Procedure.customsProcedure).up()
        .ele('customsProcedure').txt(declaration3.Procedure.customsProcedureCode).up()
        .ele('dutiableIndicator').txt(dutiableIndicatorValue).up()
        .ele('transportMode').txt(declaration3.Procedure.dutiableIndicatorCode).up()
        .ele('countryShipment').txt(iso_countrycodes.alpha2).up()
        .ele('countryDestination').txt(iso_countrycodes2.alpha2).up()
        .ele('portDischarge').txt(declaration3.Transport.portOfDischargeCode).up()
        .ele('portEntry').txt(declaration3.Transport.portOfEntryCode).up()
        .ele('clearanceStationCode').txt(declaration3.Procedure.clearanceStationCode).up()
        .ele('remarks').txt(declaration3.DeclarationGoods.remarks).up()

        .com(' Party Details ')
        .ele('traderType').txt(declaration3.Importer.importerType).up()
        .ele('individualTraderICNo').txt(declaration3.Importer.importerRegistration).up()
        .ele('individualTraderIDType').txt(declaration3.Importer.importerIdType || 'IC').up()
        .ele('individualTraderICColour').txt(declaration3.Importer.importerICColor).up()
        .ele('individualAddress').txt(declaration3.Importer.importerAddress).up()
        .ele('traderName').txt(declaration3.Importer.importerName).up()
        .ele('consigneeCompanyRegNo').txt(declaration3.Importer.importerRegistration).up()
        .ele('consigneeName').txt(declaration3.Importer.importerName).up();

    if (declaration3.Procedure.prevProcedureCode) {
      generalNode = generalNode.ele('previousCustomsProcedure').txt(declaration3.Procedure.prevProcedureCode).up();
    }
    if (declaration3.SupportingDocuments.prevDeclarationNo) {
      generalNode = generalNode.ele('previousDeclarationNo').txt(declaration3.SupportingDocuments.prevDeclarationNo).up();
    }
    if (hasOverseasTrader) {
      generalNode = generalNode
        .ele('overseasTraderCoyName').txt(declaration3.Exporter.exporterName).up()
        .ele('overseasTraderCoyRegNo').txt(declaration3.Exporter.exporterRegistration || '').up()
        .ele('overseasTraderAddress').txt(declaration3.Exporter.exporterAddress || '').up()
        .ele('overseasTraderCountry').txt((iso_countrycodesExporter && iso_countrycodesExporter.alpha2) || '').up()
        .ele('overseasTraderPostalCode').txt(declaration3.Exporter.exporterPostal || '').up()
        .ele('overseaseTelNo').txt(declaration3.Exporter.exporterPhone || '').up();
    }

    generalNode = generalNode
        .ele('dutyExemptIndicator').txt(dutyExemptIndicatorValue).up()
        .ele('ceptSchemeIndicator').txt(ceptSchemeIndicatorValue).up();

    if (ceptSchemeIndicatorValue === 'Y') {
      if (declaration3.ceptFormNo) generalNode = generalNode.ele('ceptFormNo').txt(declaration3.ceptFormNo).up();
      if (declaration3.ceptDate) generalNode = generalNode.ele('ceptDate').txt(declaration3.ceptDate).up();
    }

    generalNode = generalNode
        .com(' BillOfLadingDetails ')
        .ele('masterBillNo').txt(declaration3.Transport.bldoawb).up();

    if (declaration3.Transport.hbhawb) {
      generalNode = generalNode.ele('houseBillNo').txt(declaration3.Transport.hbhawb).up();
    }

    var root = generalNode
        .ele('vesselFlightVehicleNo').txt(declaration3.Transport.vesselNo).up()
        .ele('vesselName').txt(declaration3.Transport.vesselName).up()
        .ele('vesselFlightArrivalDate').txt(declaration3.Transport.arrivalDate).up()
        .ele('vesselFlightDepartDate').txt(declaration3.departureDate || '').up();

    var hasContainers = declaration3.Containers && declaration3.Containers.length > 0;
    if (hasContainers) {
      root = root.ele('containerTransportIndicator').txt('1').up();
    }

    root = root
        .ele('totalGrossWeight').txt(Number(declaration3.DeclarationGoods.totalGrossWeight || 0).toFixed(3)).up()
        .ele('totalGrossWeightUnit').txt(declaration3.DeclarationGoods.grossWeightUnit).up()
        .ele('totalNoPackages').txt(declaration3.DeclarationGoods.totalPackagesNo).up()
        .ele('totalNoPackagesUnit').txt(declaration3.DeclarationGoods.packageNoUnit).up();

    if (hasContainers) {
      root = root.ele('containerIndicator').txt('Y').up();
    }

    if (hasTemporaryImportDetails) {
      root = root.ele('grantedPeriodMonth').txt(declaration3.TemporaryImport.grantedPeriod).up();
    }

    root = root.com(' TransitDetails ');
    if (hasTransitDetails) {
      root = root
        .ele('transitTransportMode').txt(declaration3.Transit.modeTransport || '').up()
        .ele('transitTransportMeans').txt(declaration3.Transit.meanTransport || '').up();
      if (declaration3.Transit.officeDeptFirst) root = root.ele('transit1stCheckpoint').txt(declaration3.Transit.officeDeptFirst).up();
      if (declaration3.Transit.officeDeptSecond) root = root.ele('transit2ndCheckpoint').txt(declaration3.Transit.officeDeptSecond).up();
      if (declaration3.Transit.officeDeptThird) root = root.ele('transit3ndCheckpoint').txt(declaration3.Transit.officeDeptThird).up();
      if (declaration3.Transit.officeDeptLast) root = root.ele('transitFinalCheckpoint').txt(declaration3.Transit.officeDeptLast).up();
    }

    root = root
        .com(' Guarantee Details ')
        .ele('bgAmount').txt(Number(declaration3.SecurityDeposit.bankGuaranteeAmount || 0).toFixed(2)).up()

      .up();
  }

      for (var j = 0; j < tempInvoice.length; j++) {
        var invoiceShare = totalTempInvoiceAmount > 0 ? (tempInvoiceAmount[j] / totalTempInvoiceAmount) : 0;
        var invoiceOverride = findInvoiceOverride(tempInvoice[j]);

        root.ele('invoices')
          .ele('invoiceNumber').txt(tempInvoice[j]).up()
          .ele('invoiceDate').txt((invoiceOverride && invoiceOverride.invoiceDate) || declaration3.dateGranted).up()
          .ele('termType').txt((invoiceOverride && invoiceOverride.invoiceTerm) || declaration3.DeclarationGoods.otherChargesType).up()
          .ele('invoiceAmount').txt(tempInvoiceAmount[j].toFixed(2)).up()
          .ele('invoiceCurrency').txt((invoiceOverride && invoiceOverride.invoiceCCY) || declaration3.DeclarationGoods.invoiceCurrency).up()
          .ele('freightAmount').txt((Number(declaration3.DeclarationGoods.freightCharge) * invoiceShare).toFixed(2)).up()
          .ele('freightCurrency').txt((invoiceOverride && invoiceOverride.invoiceFreightCCY) || declaration3.DeclarationGoods.freightCurrency).up()
          .ele('insuranceAmount').txt((Number(declaration3.DeclarationGoods.insuranceAmount) * invoiceShare).toFixed(2)).up()
          .ele('insuranceCurrency').txt((invoiceOverride && invoiceOverride.invoiceInsuranceCCY) || declaration3.DeclarationGoods.insuranceCurrency).up()
          .ele('otherAmount').txt((Number(declaration3.DeclarationGoods.otherCharges) * invoiceShare).toFixed(2)).up()
          .ele('otherAmountCurrency').txt('BND').up()
        .up();
      }

      for(var i = 0; i < declaration3.Goods.length; i++){
        if(typeof declaration3.Goods[i].goodsSerialNo !== 'undefined') {
          var goodsNode = root.ele('Goods')
              .ele('goodsSerialNo').txt(declaration3.Goods[i].goodsSerialNo).up()
              .ele('goodsDescription').txt(declaration3.Goods[i].goodsDescription).up()
              .ele('goodsHSCode').txt(declaration3.Goods[i].hsCode).up();

          if (declaration3.Goods[i].subCode) {
            goodsNode = goodsNode.ele('goodsHSSubCode').txt(declaration3.Goods[i].subCode).up();
          }

          goodsNode = goodsNode
              .ele('shippingMarks').txt(declaration3.Goods[i].goodsShippingMark).up()
              .ele('countryOrigin').txt(declaration3.Goods[i].countryOrigin).up()
              .ele('quantity').txt(Number(declaration3.Goods[i].goodsQuantity).toFixed(3)).up()
              .ele('quantityUOM').txt(declaration3.Goods[i].goodsUnit).up()
              .ele('noPackages').txt(declaration3.Goods[i].goodsPackageNo).up()
              .ele('noPackagesUnit').txt(declaration3.Goods[i].goodsPackageUnit).up()
              .ele('invoiceNo').txt(declaration3.Goods[i].goodsInvoiceNo).up()
              .ele('invoiceAmount').txt(Number(declaration3.Goods[i].goodsAmount).toFixed(2)).up()
              .ele('goodsGrossWeight').txt(Number(declaration3.Goods[i].goodsWeight).toFixed(3)).up()
              .ele('goodsGrossWeightUnit').txt('KG').up();

          if (declaration3.Goods[i].goodsContainerNo) {
            goodsNode = goodsNode.ele('containerNos').txt(declaration3.Goods[i].goodsContainerNo).up();
          }

          if (declaration3.Goods[i].permitNo) {
            goodsNode = goodsNode.ele('permitDetails')
                .ele('permitApplicationType').txt(declaration3.Goods[i].permitApplicationType).up()
                .ele('permitNo').txt(declaration3.Goods[i].permitNo).up()
                .ele('permitExpiryDate').txt(declaration3.Goods[i].permitExpiryDate).up()
                .ele('permitIssuedBy').txt(declaration3.Goods[i].permitIssuedBy).up()
              .up();
          }

          goodsNode.up();
        }

      }

      if (declaration3.Containers && declaration3.Containers.length > 0) {
        for (var c = 0; c < declaration3.Containers.length; c++) {
          root.ele('containers')
              .ele('containerNumber').txt(declaration3.Containers[c].containerNumber).up()
              .ele('containerType').txt(declaration3.Containers[c].containerType).up()
              .ele('cargoStatus').txt(declaration3.Containers[c].cargoStatus).up()
              .ele('sealNumber').txt(declaration3.Containers[c].sealNumber).up()
              .ele('contianerWeight').txt(Number(declaration3.Containers[c].containerWeight).toFixed(4)).up()
              .ele('containerWeightUOM').txt(declaration3.Containers[c].containerWeightUOM).up()
            .up();
        }
      }
  // convert the XML tree to string

  var xml = root.end({ pretty: true });

  let get3name = declaration3.Importer.importerName.slice(0, 3);
  let get10invoice = selectedInvoice.slice(0, 10);
  get10invoice = get10invoice.replace(/-/g, '_').replace(/\./g, '_').replace(/\//g, '_');
  let full_file_name = "./" + get3name + "_" + get10invoice +'.xml';
  fs.writeFileSync(full_file_name, xml, function(err) {
    if (err) throw err;
  });
  res.download(get3name + "_" + get10invoice.replace(/-/g, '_').replace(/\./g, '_').replace(/\//g, '_') +'.xml');
});

const PAGE_SIZE = 50;

//HSCODE PAGE TO LOOK UP HSCODE
// Only rows shaped like a real national tariff line (e.g. 0101.21.00) are actually
// declarable — the reference data also contains heading/sub-heading rows (e.g. "01.01",
// "0102.29") that exist purely to group codes, per the BDTTC tariff book layout, and are
// never themselves selected on a declaration. (Filter now lives in postgresMars.js's
// findHsCodesPage/searchHsCodes, as a Postgres regex query.)

app.get("/hscode", requireLogin, async (req, res) => {
  const requestedPage = Math.max(parseInt(req.query.page, 10) || 1, 1);
  const q = (req.query.q || "").trim();

  const { hscode, totalCount, totalPages, currentPage } = await db.findHsCodesPage({ search: q, page: requestedPage, pageSize: PAGE_SIZE });

  res.render("hscode.ejs", { hscode, currentPage, totalPages, totalCount, q });
});

app.get("/api/hscode/search", requireLogin, async (req, res) => {
  const q = (req.query.q || "").trim();
  const skip = Math.max(parseInt(req.query.skip, 10) || 0, 0);
  const limit = 100;
  const results = await db.searchHsCodes({ search: q, skip, limit });
  res.json({ results, hasMore: results.length === limit });
});

// backs the Port of Discharge lookup - unlocode_ports has ~110k rows (the real
// UN/LOCODE port list), so this is searched on demand rather than ever sent whole.
app.get("/api/unlocodeport/search", requireLogin, async (req, res) => {
  const q = (req.query.q || "").trim();
  const skip = Math.max(parseInt(req.query.skip, 10) || 0, 0);
  const limit = 100;
  const results = await db.searchUnlocodePorts({ search: q, skip, limit });
  res.json({ results, hasMore: results.length === limit });
});

//UNLOCODE PORT LIST PAGE
app.get("/unlocodeportlist", requireLogin, async (req, res) => {
  const requestedPage = Math.max(parseInt(req.query.page, 10) || 1, 1);
  const q = (req.query.q || "").trim();

  const { unlocode_port_list, totalCount, totalPages, currentPage } = await db.findUnlocodePortsPage({ search: q, page: requestedPage, pageSize: PAGE_SIZE });

  res.render("unlocodeport.ejs", { unlocode_port_list, currentPage, totalPages, totalCount, q });
});

app.post("/unlocodeportlist/create", requireLogin, async (req, res) => {
  const { Country, Location, Name, page, q } = req.body;
  const redirectUrl = `/unlocodeportlist?page=${page || 1}&q=${encodeURIComponent(q || "")}`;
  if (!Country?.trim() || !Location?.trim() || !Name?.trim()) {
    req.flash("error", "Country, Location and Name are required.");
    return res.redirect(redirectUrl);
  }
  await db.createUnlocodePort({ Country: Country.trim(), Location: Location.trim(), Name: Name.trim() });
  res.redirect(redirectUrl);
});

app.post("/unlocodeportlist/update", requireLogin, async (req, res) => {
  const { _id, Country, Location, Name, page, q } = req.body;
  const redirectUrl = `/unlocodeportlist?page=${page || 1}&q=${encodeURIComponent(q || "")}`;
  if (!Country?.trim() || !Location?.trim() || !Name?.trim()) {
    req.flash("error", "Country, Location and Name are required.");
    return res.redirect(redirectUrl);
  }
  const updated = await db.updateUnlocodePort(_id, { Country: Country.trim(), Location: Location.trim(), Name: Name.trim() });
  if (!updated) req.flash("error", "Unlocode record not found.");
  res.redirect(redirectUrl);
});

app.post("/unlocodeportlist/delete/:id", requireLogin, requireAdmin, async (req, res) => {
  await db.deleteUnlocodePort(req.params.id);
  const { page, q } = req.query;
  res.redirect(`/unlocodeportlist?page=${page || 1}&q=${encodeURIComponent(q || "")}`);
});

//CUSTOMERS PAGE
app.get("/customers", requireLogin, async (req, res) => {
  const requestedPage = Math.max(parseInt(req.query.page, 10) || 1, 1);
  const q = (req.query.q || "").trim();

  const { customers, totalCount, totalPages, currentPage } = await db.findAllConsignees({ search: q, page: requestedPage, pageSize: PAGE_SIZE });

  res.render("customers.ejs", { customers, currentPage, totalPages, totalCount, q });
});

app.post("/customers/create", requireLogin, async (req, res) => {
  const { name, address, reg, country, telephone, postal, page, q } = req.body;
  const redirectUrl = `/customers?page=${page || 1}&q=${encodeURIComponent(q || "")}`;
  if (!name?.trim() || !address?.trim() || !reg?.trim() || !country?.trim() || !telephone?.trim() || !postal?.trim()) {
    req.flash("error", "Name, Address, Registration, Country, Telephone and Postal are required.");
    return res.redirect(redirectUrl);
  }
  await db.createConsignee({
    name: name.trim(),
    address: address.trim(),
    reg: reg.trim(),
    country: country.trim(),
    telephone: telephone.trim(),
    postal: postal.trim(),
  });
  res.redirect(redirectUrl);
});

app.post("/customers/update", requireLogin, async (req, res) => {
  const { _id, name, address, reg, country, telephone, postal, page, q } = req.body;
  const redirectUrl = `/customers?page=${page || 1}&q=${encodeURIComponent(q || "")}`;
  if (!name?.trim() || !address?.trim() || !reg?.trim() || !country?.trim() || !telephone?.trim() || !postal?.trim()) {
    req.flash("error", "Name, Address, Registration, Country, Telephone and Postal are required.");
    return res.redirect(redirectUrl);
  }
  const updated = await db.updateConsignee(_id, {
    name: name.trim(),
    address: address.trim(),
    reg: reg.trim(),
    country: country.trim(),
    telephone: telephone.trim(),
    postal: postal.trim(),
  });
  if (!updated) req.flash("error", "Customer record not found.");
  res.redirect(redirectUrl);
});

app.post("/customers/delete/:id", requireLogin, requireAdmin, async (req, res) => {
  await db.deleteConsignee(req.params.id);
  const { page, q } = req.query;
  res.redirect(`/customers?page=${page || 1}&q=${encodeURIComponent(q || "")}`);
});

/* USER MANAGEMENT (Admin only) */

app.get("/users", requireLogin, requireAdmin, async (req, res) => {
  const users = await db.findAllUsers();
  res.render("users.ejs", { users });
});

app.post("/users/create", requireLogin, requireAdmin, async (req, res) => {
  const { name, email, password, phone, idType, icNo, icColor, designation, company } = req.body;
  if (!name?.trim() || !email?.trim() || !password?.trim()) {
    req.flash("error", "Name, Email and Password are required.");
    return res.redirect("/users");
  }
  const existing = await db.findUserByEmail(email.trim());
  if (existing) {
    req.flash("error", "A user with that email already exists.");
    return res.redirect("/users");
  }
  const hashedPassword = await bcrypt.hash(password, 10);
  await db.createUser({
    name: name.trim(),
    email: email.trim(),
    password: hashedPassword,
    phone: (phone || "").trim(),
    idType: (idType || "").trim(),
    icNo: (icNo || "").trim(),
    icColor: (icColor || "").trim(),
    designation: (designation || "").trim(),
    company: (company || "").trim() || null,
  });
  req.flash("success", "User created.");
  res.redirect("/users");
});

app.post("/users/update", requireLogin, requireAdmin, async (req, res) => {
  const { _id, name, email, password, phone, idType, icNo, icColor, designation, company } = req.body;
  if (!name?.trim() || !email?.trim()) {
    req.flash("error", "Name and Email are required.");
    return res.redirect("/users");
  }
  const existing = await db.findUserByEmailExcludingId(email.trim(), _id);
  if (existing) {
    req.flash("error", "A user with that email already exists.");
    return res.redirect("/users");
  }
  const update = {
    name: name.trim(),
    email: email.trim(),
    phone: (phone || "").trim(),
    idType: (idType || "").trim(),
    icNo: (icNo || "").trim(),
    icColor: (icColor || "").trim(),
    designation: (designation || "").trim(),
  };
  const trimmedCompany = (company || "").trim();
  update.company = trimmedCompany || null;
  if (password?.trim()) {
    update.password = await bcrypt.hash(password.trim(), 10);
  }
  const updated = await db.updateUser(_id, update);
  if (!updated) req.flash("error", "User not found.");
  else req.flash("success", "User updated.");
  res.redirect("/users");
});

app.post("/users/delete/:id", requireLogin, requireAdmin, async (req, res) => {
  if (req.params.id === String(req.user._id)) {
    req.flash("error", "You cannot delete your own account.");
    return res.redirect("/users");
  }
  await db.deleteUser(req.params.id);
  req.flash("success", "User deleted.");
  res.redirect("/users");
});

//unfinished pages
app.get("/wip", requireLogin, (req, res) => {
  res.render("wip.ejs")
})

//logging out
app.delete("/logout", (req, res) => {
  req.logout(function(err) {
    if (err) { 
      return next(err); 
    };})
  res.redirect("/login");
});


//app.listen(3000, () => console.log("Server is running"));
const PORT = process.env.PORT || 3000;
app.listen(PORT, console.log(`Server start on ${PORT}`))
//
